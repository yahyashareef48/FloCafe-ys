'use client';

import { useEffect, useMemo, useRef, type ComponentProps, type ReactNode } from 'react';
import { GripVertical, Search, SlidersHorizontal } from 'lucide-react';
import { PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom';
import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import toast from 'react-hot-toast';
import type { Category, Product, ProductVariant } from '@/lib/types';
import { useCartStore } from '@/store/cart';
import { usePosSettingsStore } from '@/store/pos-settings';
import { nameToColor } from '@/lib/image-utils';
import TagBadge from './DietaryBadge';
import { productNeedsCustomizer } from '@/lib/product-variants';
import api from '@/lib/api';
import { useTranslations } from 'use-intl';
import { fractionalQuantityStep, parseDbTimestamp } from '@/lib/utils';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { resolveScannedProduct } from '@/lib/scale-barcode';
import { subscribeToQuickSearch } from '@/lib/quick-search';
import { parseQuantitySearch } from '@/lib/quantity-search';
import {
  groupByCategory,
  moveWithinOrder,
  sortByCustomOrder,
  sortByUses,
  sortCategories,
  sortProducts,
  type PosCategorySort,
  type PosItemSort,
} from '@/lib/pos-sort';
import CollapsiblePosChoices from './CollapsiblePosChoices';
import ProductCardLayoutMenu from './ProductCardLayoutMenu';
import { ProductOfferBadge } from '@/components/offers/pos/ProductOfferBadge';
import type { ProductOfferBadge as OfferBadge } from '@/lib/cart-offers';

// A card is a button, which the default sensor refuses to drag from. A touch needs a short hold so
// a swipe across the cards is not taken as a drag.
const arrangeSensors: ComponentProps<typeof DragDropProvider>['sensors'] = (defaults) => [
  ...defaults.filter((sensor) => sensor !== PointerSensor),
  PointerSensor.configure({
    activationConstraints: (event) =>
      event.pointerType === 'touch'
        ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 8 })]
        : [new PointerActivationConstraints.Distance({ value: 6 })],
    preventActivation: () => false,
  }),
];

/** A card that can be dragged to a new place while the POS arranges its cards. */
function SortableCard({
  id,
  index,
  group,
  children,
}: {
  id: string;
  index: number;
  group: string;
  children: ReactNode;
}) {
  const { ref, isDragging } = useSortable({ id, index, group });
  return (
    <div
      ref={ref}
      data-testid="pos-arrange-card"
      data-product-id={id}
      className={`min-w-0 grid cursor-grab touch-none select-none rounded-xl *:pointer-events-none outline-2 outline-dashed outline-offset-2 outline-brand/50 ${isDragging ? 'opacity-60' : ''}`}
    >
      {children}
    </div>
  );
}

/** The category chip shared by both category row modes. */
function CategoryChip({
  categoryName,
  categoryColor,
  isSelected,
  onSelect,
}: {
  categoryName: string;
  categoryColor: string | null;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const colorClasses = getCategoryColorClasses(categoryColor);
  return (
    <button
      onClick={onSelect}
      title={categoryName}
      className={`max-w-56 truncate px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
        isSelected
          ? colorClasses
            ? `${colorClasses.activeBg} ${colorClasses.activeText}`
            : 'bg-brand text-white'
          : colorClasses
            ? `${colorClasses.bg} ${colorClasses.text} border ${colorClasses.border} hover:opacity-80`
            : 'bg-card text-foreground border border-border hover:bg-muted'
      }`}
    >
      {categoryName}
    </button>
  );
}

/**
 * The category row. The cashier POS opts into the measured collapse row; the
 * Server App keeps the horizontal-scroll layout unchanged.
 */
function CategoryRow({
  className,
  collapse,
  categories,
  selectedCategory,
  setSelectedCategory,
  allLabel,
  resetKey,
}: {
  className: string;
  collapse: boolean;
  categories: Category[];
  selectedCategory: Category['id'] | null;
  setSelectedCategory: (id: Category['id'] | null) => void;
  allLabel: string;
  resetKey: string | null;
}) {
  const allChip = (
    <button
      onClick={() => setSelectedCategory(null)}
      title={collapse ? allLabel : undefined}
      className={`${collapse ? 'min-w-0 truncate ' : ''}px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
        !selectedCategory
          ? 'bg-brand text-white'
          : 'bg-card text-foreground border border-border hover:bg-muted'
      }`}
    >
      {allLabel}
    </button>
  );

  const categoryChips = categories
    .filter((cat) => cat.id != null)
    .map((cat) => ({
      key: String(cat.id),
      render: () => (
        <CategoryChip
          categoryName={cat.name}
          categoryColor={cat.color}
          isSelected={selectedCategory === cat.id}
          onSelect={() => setSelectedCategory(cat.id)}
        />
      ),
    }));

  if (!collapse) {
    return (
      <div
        data-testid="pos-category-row"
        className={`flex flex-nowrap gap-2 ${className} overflow-x-auto`}
      >
        {allChip}
        {categoryChips.map((chip) => (
          <div key={chip.key}>{chip.render()}</div>
        ))}
      </div>
    );
  }

  return (
    <div className={className}>
      <CollapsiblePosChoices
        data-testid="pos-category-row"
        ariaLabel={allLabel}
        resetKey={resetKey}
        choices={[
          { key: 'all', node: allChip },
          ...categoryChips.map((chip) => ({
            key: chip.key,
            node: chip.render(),
          })),
        ]}
        mandatoryKeys={['all', ...(selectedCategory != null ? [String(selectedCategory)] : [])]}
      />
    </div>
  );
}

function isValidProductQuantity(product: Product, quantity: number): boolean {
  if (!Number.isFinite(quantity) || quantity <= 0) return false;
  if (Number.isInteger(quantity)) return true;
  const step = fractionalQuantityStep(product);
  return step !== null && Math.abs(quantity / step - Math.round(quantity / step)) <= 1e-8;
}

const CATEGORY_COLORS: Record<
  string,
  {
    bg: string;
    text: string;
    border: string;
    activeBg: string;
    activeText: string;
  }
> = {
  red: {
    bg: 'bg-red-50 dark:bg-red-950/40',
    text: 'text-red-700 dark:text-red-300',
    border: 'border-red-200 dark:border-red-800/40',
    activeBg: 'bg-red-500',
    activeText: 'text-white',
  },
  orange: {
    bg: 'bg-orange-50 dark:bg-orange-950/40',
    text: 'text-orange-700 dark:text-orange-300',
    border: 'border-orange-200 dark:border-orange-800/40',
    activeBg: 'bg-orange-500',
    activeText: 'text-white',
  },
  amber: {
    bg: 'bg-amber-50 dark:bg-amber-950/40',
    text: 'text-amber-700 dark:text-amber-300',
    border: 'border-amber-200 dark:border-amber-800/40',
    activeBg: 'bg-amber-500',
    activeText: 'text-white',
  },
  yellow: {
    bg: 'bg-yellow-50 dark:bg-yellow-950/40',
    text: 'text-yellow-700 dark:text-yellow-300',
    border: 'border-yellow-200 dark:border-yellow-800/40',
    activeBg: 'bg-yellow-500',
    activeText: 'text-white',
  },
  lime: {
    bg: 'bg-lime-50 dark:bg-lime-950/40',
    text: 'text-lime-700 dark:text-lime-300',
    border: 'border-lime-200 dark:border-lime-800/40',
    activeBg: 'bg-lime-500',
    activeText: 'text-white',
  },
  green: {
    bg: 'bg-green-50 dark:bg-green-950/40',
    text: 'text-green-700 dark:text-green-300',
    border: 'border-green-200 dark:border-green-800/40',
    activeBg: 'bg-green-500',
    activeText: 'text-white',
  },
  emerald: {
    bg: 'bg-emerald-50 dark:bg-emerald-950/40',
    text: 'text-emerald-700 dark:text-emerald-300',
    border: 'border-emerald-200 dark:border-emerald-800/40',
    activeBg: 'bg-emerald-500',
    activeText: 'text-white',
  },
  teal: {
    bg: 'bg-teal-50 dark:bg-teal-950/40',
    text: 'text-teal-700 dark:text-teal-300',
    border: 'border-teal-200 dark:border-teal-800/40',
    activeBg: 'bg-teal-500',
    activeText: 'text-white',
  },
  cyan: {
    bg: 'bg-cyan-50 dark:bg-cyan-950/40',
    text: 'text-cyan-700 dark:text-cyan-300',
    border: 'border-cyan-200 dark:border-cyan-800/40',
    activeBg: 'bg-cyan-500',
    activeText: 'text-white',
  },
  sky: {
    bg: 'bg-sky-50 dark:bg-sky-950/40',
    text: 'text-sky-700 dark:text-sky-300',
    border: 'border-sky-200 dark:border-sky-800/40',
    activeBg: 'bg-sky-500',
    activeText: 'text-white',
  },
  blue: {
    bg: 'bg-blue-50 dark:bg-blue-950/40',
    text: 'text-blue-700 dark:text-blue-300',
    border: 'border-blue-200 dark:border-blue-800/40',
    activeBg: 'bg-blue-500',
    activeText: 'text-white',
  },
  indigo: {
    bg: 'bg-indigo-50 dark:bg-indigo-950/40',
    text: 'text-indigo-700 dark:text-indigo-300',
    border: 'border-indigo-200 dark:border-indigo-800/40',
    activeBg: 'bg-indigo-500',
    activeText: 'text-white',
  },
  violet: {
    bg: 'bg-violet-50 dark:bg-violet-950/40',
    text: 'text-violet-700 dark:text-violet-300',
    border: 'border-violet-200 dark:border-violet-800/40',
    activeBg: 'bg-violet-500',
    activeText: 'text-white',
  },
  purple: {
    bg: 'bg-purple-50 dark:bg-purple-950/40',
    text: 'text-purple-700 dark:text-purple-300',
    border: 'border-purple-200 dark:border-purple-800/40',
    activeBg: 'bg-purple-500',
    activeText: 'text-white',
  },
  fuchsia: {
    bg: 'bg-fuchsia-50 dark:bg-fuchsia-950/40',
    text: 'text-fuchsia-700 dark:text-fuchsia-300',
    border: 'border-fuchsia-200 dark:border-fuchsia-800/40',
    activeBg: 'bg-fuchsia-500',
    activeText: 'text-white',
  },
  pink: {
    bg: 'bg-pink-50 dark:bg-pink-950/40',
    text: 'text-pink-700 dark:text-pink-300',
    border: 'border-pink-200 dark:border-pink-800/40',
    activeBg: 'bg-pink-500',
    activeText: 'text-white',
  },
  rose: {
    bg: 'bg-rose-50 dark:bg-rose-950/40',
    text: 'text-rose-700 dark:text-rose-300',
    border: 'border-rose-200 dark:border-rose-800/40',
    activeBg: 'bg-rose-500',
    activeText: 'text-white',
  },
};

function getCategoryColorClasses(color: string | null | undefined) {
  if (!color) return null;
  return CATEGORY_COLORS[color.toLowerCase()] || null;
}

interface Props {
  categories: Category[];
  products: Product[];
  selectedCategory: string | null;
  setSelectedCategory: (id: string | null) => void;
  search: string;
  setSearch: (s: string) => void;
  currency: string;
  onProductClick: (product: Product, quantity: number) => void;
  /** A scanned variant goes through the cart customizer, so required add-ons and sold-out gating still apply. */
  onScannedVariant: (product: Product, variant: ProductVariant, quantity: number) => void;
  sidebarOpen?: boolean;
  /** Overrides for hosts that keep their own cart, such as the Server App's tableside draft. */
  cartQuantities?: ReadonlyMap<Product['id'], number>;
  onScaledProduct: (product: Product, quantity: number) => void;
  formatPrice?: (amount: number) => string;
  showImages?: boolean;
  gridClassName?: string;
  searchPlaceholder?: string;
  disabled?: boolean;
  /** Cashier-POS opt-in: measured collapsed category row with a toggle. */
  collapseCategories?: boolean;
  categorySort?: PosCategorySort;
  itemSort?: PosItemSort;
  /** Cashier-POS opt-in: per-device cards-per-row, text size, and picture controls. */
  editableLayout?: boolean;
  /** Live automatic item offers by product id; absent while offers are off. */
  offerBadges?: ReadonlyMap<string, OfferBadge>;
}

export default function ProductGrid({
  categories,
  products,
  selectedCategory,
  setSelectedCategory,
  search,
  setSearch,
  onProductClick,
  onScannedVariant,
  sidebarOpen = true,
  cartQuantities: cartQuantitiesOverride,
  onScaledProduct,
  formatPrice,
  showImages,
  gridClassName,
  searchPlaceholder,
  disabled = false,
  collapseCategories = false,
  categorySort = 'saved',
  itemSort = 'saved',
  editableLayout = false,
  offerBadges,
}: Props) {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const cart = useCartStore();
  const {
    showProductImages: showProductImagesSetting,
    posGridColumns,
    posCardTextScale,
    posCardShape,
    posCardOrder,
    posGroupByCategory,
    posCustomOrder,
    posProductUses,
    posArrangingCards,
    setPosCardOrder,
    setPosCustomOrder,
    recordPosProductUse,
    setPosArrangingCards,
  } = usePosSettingsStore();
  const cardOrder = editableLayout ? posCardOrder : 'store';
  const groupSections = editableLayout && posGroupByCategory;
  const arranging = editableLayout && posArrangingCards;
  const showProductImages = showImages ?? showProductImagesSetting;
  const gridColumns = editableLayout ? posGridColumns : null;
  const textScale = editableLayout ? posCardTextScale : 1;
  const cardShape = editableLayout ? posCardShape : 'square';
  const rows = cardShape === 'rows';
  const aspectClass =
    cardShape === 'rectangle'
      ? 'aspect-[4/3]'
      : cardShape === 'tall'
        ? 'aspect-[3/4]'
        : 'aspect-square';
  // cqi caps keep text inside narrow cards (many per row or large text) instead of overflowing.
  const scaledFont = (rem: number, maxCqi?: number) => ({
    fontSize: maxCqi ? `min(${rem * textScale}rem, ${maxCqi}cqi)` : `${rem * textScale}rem`,
  });
  const t = useTranslations('pos');
  const validateSelectionQuantity = (product: Product, quantity: number) => {
    if (isValidProductQuantity(product, quantity)) return true;
    toast.error(t('orderQuantityInvalid'));
    return false;
  };
  const tenantFmt = useFormatCurrency();
  const fmt = formatPrice ?? tenantFmt;
  useEffect(() => {
    const focusSearchInput = () => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    return subscribeToQuickSearch(focusSearchInput);
  }, []);
  const cartStoreQuantities = useMemo(() => {
    const quantities = new Map<Product['id'], number>();
    for (const item of cart.items) {
      quantities.set(item.product.id, (quantities.get(item.product.id) || 0) + item.quantity);
    }
    return quantities;
  }, [cart.items]);
  const cartQuantities = cartQuantitiesOverride ?? cartStoreQuantities;

  const parsedSearch = useMemo(() => parseQuantitySearch(search), [search]);
  const activeQuery = parsedSearch ? parsedSearch.query : search;

  const sortedCategories = useMemo(
    () => sortCategories(categories, categorySort),
    [categories, categorySort],
  );
  const sortedProducts = useMemo(() => {
    if (cardOrder === 'popular') return sortByUses(products, posProductUses);
    if (cardOrder === 'custom') {
      return sortByCustomOrder(sortProducts(products, itemSort), posCustomOrder);
    }
    return sortProducts(products, itemSort);
  }, [products, itemSort, cardOrder, posProductUses, posCustomOrder]);

  // Arranging starts from the order on screen, then keeps whatever is dragged.
  useEffect(() => {
    if (!arranging || cardOrder === 'custom') return;
    setPosCustomOrder(sortedProducts.map((product) => String(product.id)));
    setPosCardOrder('custom');
  }, [arranging, cardOrder, sortedProducts, setPosCustomOrder, setPosCardOrder]);

  const noteUse = (product: Product) => {
    if (editableLayout) recordPosProductUse(String(product.id));
  };

  const filtered = sortedProducts.filter((p) => {
    const matchCat = !selectedCategory || p.category_id === selectedCategory;
    const matchSearch = !activeQuery || p.name.toLowerCase().includes(activeQuery.toLowerCase());
    return matchCat && matchSearch;
  });

  const gridClass = `grid ${rows ? 'gap-2' : 'gap-3'} ${gridColumns ? '' : rows ? 'grid-cols-1' : (gridClassName ?? (sidebarOpen ? 'grid-cols-4' : 'grid-cols-5'))}`;
  const gridStyle = gridColumns
    ? { gridTemplateColumns: `repeat(${gridColumns}, minmax(0, 1fr))` }
    : undefined;
  const showSectionHeaders = groupSections && !selectedCategory;
  const sections = showSectionHeaders
    ? groupByCategory(filtered, sortedCategories)
    : [{ category: null, products: filtered }];
  const sectionKey = (category: Category | null) => (category ? String(category.id) : 'other');

  const handleArrangeEnd = (event: DragEndEvent) => {
    const source = event.operation.source;
    if (event.canceled || !isSortable(source)) return;
    // Cards keep to their own category section; a drop into another one is ignored.
    if (source.group !== source.initialGroup) return;
    const section = sections.find((entry) => sectionKey(entry.category) === source.initialGroup);
    if (!section) return;
    const fullOrder = sortByCustomOrder(sortProducts(products, itemSort), posCustomOrder).map(
      (product) => String(product.id),
    );
    const visible = section.products.map((product) => String(product.id));
    setPosCustomOrder(moveWithinOrder(fullOrder, visible, source.initialIndex, source.index));
  };

  const renderPrice = (product: Product, offer: OfferBadge | undefined) =>
    offer ? (
      <>
        <span className="me-1 text-[0.75em] font-normal text-muted-foreground line-through">
          {fmt(Number(product.price))}
        </span>
        <span data-testid="pos-product-offer-price">{fmt(offer.offerPrice)}</span>
      </>
    ) : (
      fmt(Number(product.price))
    );

  const renderCard = (product: Product) => {
    const inCartQty = cartQuantities.get(product.id) || 0;
    const offer = offerBadges?.get(String(product.id));
    const stockBadge = !product.track_inventory
      ? null
      : product.stock_quantity <= 0
        ? {
            label: t('outOfStock'),
            className:
              'bg-red-100 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/40',
          }
        : product.stock_quantity <= (product.low_stock_threshold || 0)
          ? {
              label: t('lowStock'),
              className:
                'bg-orange-100 dark:bg-orange-950/40 text-orange-700 dark:text-orange-300 border-orange-200 dark:border-orange-800/40',
            }
          : null;
    const selectProduct = () => {
      if (disabled || arranging) return;
      const quantity = parsedSearch?.quantity ?? 1;
      if (!validateSelectionQuantity(product, quantity)) return;
      noteUse(product);
      onProductClick(product, quantity);
    };

    if (rows) {
      return (
        <button
          key={product.id}
          data-testid="pos-product-card"
          data-shape="rows"
          type="button"
          disabled={disabled}
          onClick={selectProduct}
          className="bg-card rounded-xl px-3 py-2.5 border border-border hover:border-brand/40 active:border-brand active:bg-muted/40 transition-all text-start cursor-pointer touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-3 min-w-0"
        >
          {showProductImages && (
            <span
              className="relative shrink-0 w-10 h-10 rounded-lg overflow-hidden flex items-center justify-center text-xs font-bold text-white"
              style={{ backgroundColor: nameToColor(product.name) }}
            >
              {product.name.substring(0, 2).toUpperCase()}
              {product.has_image && (
                <img
                  src={`${api.defaults.baseURL}/products/${product.id}/image?t=${product.updated_at ? parseDbTimestamp(product.updated_at).getTime() : 0}`}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover"
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.display = 'none';
                  }}
                />
              )}
            </span>
          )}
          <span className="flex-1 min-w-0">
            <span className="block font-medium text-foreground truncate" style={scaledFont(0.9375)}>
              {product.name}
            </span>
            {stockBadge && (
              <span
                className={`inline-block mt-0.5 text-[10px] font-bold px-2 py-0.5 rounded-full border ${stockBadge.className}`}
              >
                {stockBadge.label}
              </span>
            )}
          </span>
          {offer && <ProductOfferBadge badge={offer} formatPrice={fmt} />}
          {product.tags && product.tags.length > 0 && <TagBadge tag={product.tags[0]} />}
          {productNeedsCustomizer(product) && (
            <SlidersHorizontal
              size={16}
              className="shrink-0 text-muted-foreground"
              aria-label={t('customisable')}
            />
          )}
          {inCartQty > 0 && (
            <span className="shrink-0 bg-brand text-white text-xs min-w-6 h-6 px-1.5 rounded-full flex items-center justify-center font-bold">
              {inCartQty}
            </span>
          )}
          <span
            className="shrink-0 text-brand dark:text-indigo-300 font-bold"
            style={scaledFont(1)}
          >
            {renderPrice(product, offer)}
          </span>
        </button>
      );
    }

    return (
      <button
        key={product.id}
        data-testid="pos-product-card"
        data-shape={cardShape}
        style={editableLayout ? { containerType: 'inline-size' } : undefined}
        type="button"
        disabled={disabled}
        onClick={selectProduct}
        className="flex min-h-36 min-w-0 flex-col bg-card rounded-xl p-2.5 border border-border hover:border-brand/40 active:border-brand active:bg-muted/40 hover:shadow-md transition-all text-start relative cursor-pointer overflow-hidden touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {stockBadge && (
          <span
            className={`absolute top-2 start-2 text-[10px] font-bold px-2 py-0.5 rounded-full z-10 shadow-sm border pointer-events-none ${stockBadge.className}`}
          >
            {stockBadge.label}
          </span>
        )}
        {inCartQty > 0 && (
          <span className="absolute top-0 end-0 bg-brand text-white text-xs w-6 h-6 rounded-es-lg flex items-center justify-center font-bold z-10">
            {inCartQty}
          </span>
        )}

        {showProductImages && (
          <div
            className={`w-full shrink-0 ${aspectClass} rounded-lg mb-3 relative overflow-hidden`}
          >
            {/* Always-visible background tile — no flash when image loads */}
            <div
              className="absolute inset-0 flex items-center justify-center"
              style={{ backgroundColor: nameToColor(product.name) }}
            >
              <span className="text-2xl font-bold text-white">
                {product.name.substring(0, 2).toUpperCase()}
              </span>
            </div>

            {/* Image overlays the tile when available */}
            {product.has_image && (
              <img
                src={`${api.defaults.baseURL}/products/${product.id}/image?t=${product.updated_at ? parseDbTimestamp(product.updated_at).getTime() : 0}`}
                alt={product.name}
                className="absolute inset-0 w-full h-full object-cover rounded-lg"
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = 'none';
                }}
              />
            )}

            {product.tags && product.tags.length > 0 && (
              <span className="absolute bottom-1.5 end-1.5 z-10">
                <TagBadge tag={product.tags[0]} />
              </span>
            )}
            {offer && (
              <span className="absolute bottom-1.5 start-1.5 z-10 max-w-[70%]">
                <ProductOfferBadge badge={offer} formatPrice={fmt} />
              </span>
            )}
          </div>
        )}

        {showProductImages || !editableLayout ? (
          <h3
            className="font-medium text-foreground text-sm line-clamp-2 leading-snug"
            style={editableLayout ? scaledFont(0.875, 11) : undefined}
          >
            {product.name}
          </h3>
        ) : (
          <div
            data-testid="pos-product-text-tile"
            className={`w-full shrink-0 ${aspectClass} rounded-lg mb-2 flex items-center justify-center px-1 py-2 text-center`}
            style={{ backgroundColor: nameToColor(product.name) }}
          >
            <h3
              className="font-bold text-white line-clamp-4 leading-tight break-words hyphens-auto"
              style={scaledFont(1, 13)}
            >
              {product.name}
            </h3>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-x-1 mt-1">
          <p
            className="flex min-w-0 flex-wrap items-baseline text-brand dark:text-indigo-300 font-bold"
            style={editableLayout ? scaledFont(1, 14) : undefined}
          >
            {renderPrice(product, offer)}
          </p>
          <div className="flex items-center gap-1 shrink-0">
            {!showProductImages && product.tags && product.tags.length > 0 && (
              <TagBadge tag={product.tags[0]} />
            )}
            {productNeedsCustomizer(product) && (
              <span
                className="touch-target -me-2 -my-2 rounded-lg text-muted-foreground"
                title={t('customisable')}
                aria-label={t('customisable')}
              >
                <SlidersHorizontal size={16} />
              </span>
            )}
          </div>
        </div>
        {!showProductImages && offer && (
          <div className="mt-1 flex w-full min-w-0">
            <ProductOfferBadge badge={offer} formatPrice={fmt} />
          </div>
        )}
      </button>
    );
  };

  const sectionViews = sections.map((section) => {
    const key = sectionKey(section.category);
    return (
      <section
        key={key}
        data-testid="pos-category-section"
        className={showSectionHeaders ? 'mb-5' : undefined}
      >
        {showSectionHeaders && (
          <h2
            data-testid="pos-category-section-title"
            className="mb-2 px-0.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
          >
            {section.category?.name ?? t('otherCategory')}
          </h2>
        )}
        <div className={gridClass} style={gridStyle}>
          {section.products.map((product, index) =>
            arranging ? (
              <SortableCard key={product.id} id={String(product.id)} index={index} group={key}>
                {renderCard(product)}
              </SortableCard>
            ) : (
              renderCard(product)
            ),
          )}
        </div>
      </section>
    );
  });

  return (
    <div
      data-testid="pos-product-grid"
      className="flex-1 flex flex-col min-w-0 h-full overflow-hidden"
    >
      <div className="shrink-0 mb-3">
        <div className="flex items-center gap-2 mb-2">
          <div className="relative flex-1 min-w-0">
            <Search
              size={16}
              className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.nativeEvent?.isComposing ||
                  (e as { isComposing?: boolean }).isComposing ||
                  e.keyCode === 229
                ) {
                  return;
                }
                if (e.key !== 'Enter' || disabled) return;
                // Typed or pasted barcode, or multiplier search (e.g. 3*latte)
                const trimmed = search.trim();
                if (!trimmed) return;
                const rawMatch = resolveScannedProduct(trimmed, products);
                const parsedQty = rawMatch ? null : parseQuantitySearch(trimmed);
                const targetCode = parsedQty ? parsedQty.query : trimmed;
                if (!targetCode) return;
                const quantityToAdd = parsedQty ? parsedQty.quantity : 1;
                const match = rawMatch ?? resolveScannedProduct(targetCode, products);
                if (match) {
                  if (match.scaleBarcode) {
                    const matchedQuantity = match.quantity * quantityToAdd;
                    if (!validateSelectionQuantity(match.product, matchedQuantity)) return;
                    noteUse(match.product);
                    onScaledProduct(match.product, matchedQuantity);
                  } else if (match.variant) {
                    if (!validateSelectionQuantity(match.product, quantityToAdd)) return;
                    noteUse(match.product);
                    onScannedVariant(match.product, match.variant, quantityToAdd);
                  } else {
                    if (!validateSelectionQuantity(match.product, quantityToAdd)) return;
                    noteUse(match.product);
                    onProductClick(match.product, quantityToAdd);
                  }
                  setSearch('');
                  return;
                }

                const matchedProduct =
                  filtered.find((p) => p.name.toLowerCase() === targetCode.toLowerCase()) ||
                  (filtered.length === 1 ? filtered[0] : null);

                if (matchedProduct) {
                  if (!validateSelectionQuantity(matchedProduct, quantityToAdd)) return;
                  noteUse(matchedProduct);
                  onProductClick(matchedProduct, quantityToAdd);
                  setSearch('');
                }
              }}
              placeholder={searchPlaceholder ?? `${t('searchProducts')} [/]`}
              data-testid="pos-product-search"
              className="w-full ps-9 pe-8 py-2 bg-card border border-border rounded-xl focus:border-brand outline-none transition-colors text-sm"
            />
            {!search && (
              <kbd className="hidden sm:inline-flex absolute end-3 top-1/2 -translate-y-1/2 px-1.5 py-0.5 rounded border border-border bg-muted text-[10px] font-mono text-muted-foreground pointer-events-none">
                /
              </kbd>
            )}
          </div>
          {editableLayout && <ProductCardLayoutMenu />}
        </div>
        <CategoryRow
          className="pb-1"
          collapse={collapseCategories}
          categories={sortedCategories}
          selectedCategory={selectedCategory}
          setSelectedCategory={setSelectedCategory}
          allLabel={t('allCategories')}
          resetKey={
            collapseCategories
              ? cart.customer?.id == null
                ? null
                : String(cart.customer.id)
              : null
          }
        />
      </div>

      {arranging && (
        <div
          data-testid="pos-arrange-banner"
          className="shrink-0 mb-2 flex items-center gap-2 rounded-xl border border-brand/40 bg-brand/10 px-3 py-2 text-sm text-foreground"
        >
          <GripVertical size={16} className="shrink-0 text-brand" />
          <span className="flex-1 min-w-0">{t('arrangeCardsHint')}</span>
          <button
            type="button"
            data-testid="pos-arrange-done"
            onClick={() => setPosArrangingCards(false)}
            className="shrink-0 rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white"
          >
            {t('arrangeCardsDone')}
          </button>
        </div>
      )}

      {/* min-h-0 overrides the content-based automatic minimum size, so a long
          catalog scrolls inside the grid instead of growing past the viewport. */}
      <div
        data-testid="pos-catalog-scroll"
        className="flex-1 min-h-0 overflow-y-auto pb-20 md:pb-0"
      >
        {arranging ? (
          <DragDropProvider sensors={arrangeSensors} onDragEnd={handleArrangeEnd}>
            {sectionViews}
          </DragDropProvider>
        ) : (
          sectionViews
        )}
      </div>
    </div>
  );
}
