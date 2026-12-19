'use client';

import { createContext, useContext, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type { Category, Product } from '@/lib/types';
import type { CustomPaymentMethod } from '@/lib/payment-methods';
import type { ChargeDefinition } from '@/lib/charges';
import type { OfferTargets } from '@/lib/offers';
import { FieldError, Segmented } from './fields';

export interface OfferCatalog {
  products: Product[];
  categories: Category[];
  charges: ChargeDefinition[];
  paymentMethods: CustomPaymentMethod[];
}

export const OfferCatalogContext = createContext<OfferCatalog>({
  products: [],
  categories: [],
  charges: [],
  paymentMethods: [],
});

type TargetList = keyof Pick<
  OfferTargets,
  'productIds' | 'variantIds' | 'categoryIds' | 'excludeProductIds' | 'excludeCategoryIds'
>;
type PickerTab = 'categories' | 'products' | 'exclude';

function countTargets(targets: OfferTargets): number {
  return (
    (targets.productIds?.length ?? 0) +
    (targets.variantIds?.length ?? 0) +
    (targets.categoryIds?.length ?? 0) +
    (targets.tags?.length ?? 0) +
    (targets.excludeProductIds?.length ?? 0) +
    (targets.excludeCategoryIds?.length ?? 0)
  );
}

function orderedCategories(categories: Category[]): { category: Category; depth: number }[] {
  const byParent = new Map<string | null, Category[]>();
  for (const category of categories) {
    const parent =
      category.parent_id && categories.some((c) => c.id === category.parent_id)
        ? category.parent_id
        : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), category]);
  }
  const out: { category: Category; depth: number }[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const category of byParent.get(parent) ?? []) {
      out.push({ category, depth });
      if (depth < 8) visit(category.id, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

function CheckRow({
  label,
  checked,
  onChange,
  depth = 0,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  depth?: number;
}) {
  return (
    <label
      className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 text-sm hover:bg-muted"
      style={{ paddingInlineStart: `${0.5 + depth * 1.25}rem` }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-5 w-5 shrink-0 accent-brand"
      />
      <span className="min-w-0 truncate">{label}</span>
    </label>
  );
}

export function TargetsPicker({
  label,
  targets,
  onChange,
  invalid = false,
}: {
  label: string;
  targets: OfferTargets;
  onChange: (targets: OfferTargets) => void;
  invalid?: boolean;
}) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const { products, categories } = useContext(OfferCatalogContext);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>('categories');
  const [query, setQuery] = useState('');

  const count = countTargets(targets);
  const needle = query.trim().toLowerCase();
  const categoryRows = useMemo(() => orderedCategories(categories), [categories]);
  const visibleCategories = needle
    ? categoryRows.filter(({ category }) => category.name.toLowerCase().includes(needle))
    : categoryRows;
  const visibleProducts = needle
    ? products.filter((product) => product.name.toLowerCase().includes(needle))
    : products;

  const has = (list: TargetList, id: string) => targets[list]?.includes(id) ?? false;
  const toggle = (list: TargetList, id: string, checked: boolean) => {
    const current = targets[list] ?? [];
    const next = checked ? [...current, id] : current.filter((candidate) => candidate !== id);
    const updated: OfferTargets = { ...targets };
    if (next.length > 0) updated[list] = next;
    else delete updated[list];
    onChange(updated);
  };

  return (
    <div>
      <span className="text-sm text-muted-foreground">{label}</span>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          'mt-1 flex w-full min-h-11 items-center justify-between gap-2 rounded-lg border bg-background px-3 text-start text-sm',
          invalid ? 'border-destructive' : 'border-border',
        )}
      >
        <span>{count === 0 ? t('allItems') : t('selectedCount', { count })}</span>
        <ChevronRight size={16} className="shrink-0 text-muted-foreground rtl:rotate-180" />
      </button>
      <FieldError show={invalid} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
          </DialogHeader>
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { value: 'categories', label: t('categories') },
              { value: 'products', label: t('products') },
              { value: 'exclude', label: t('exclude') },
            ]}
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={tCommon('search')}
            className="w-full min-h-11 rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand"
          />
          <div className="min-h-0 flex-1 overflow-y-auto">
            {tab === 'categories' &&
              visibleCategories.map(({ category, depth }) => (
                <CheckRow
                  key={category.id}
                  label={category.name}
                  depth={needle ? 0 : depth}
                  checked={has('categoryIds', category.id)}
                  onChange={(checked) => toggle('categoryIds', category.id, checked)}
                />
              ))}
            {tab === 'products' &&
              visibleProducts.map((product) => {
                const variants = (product.variants ?? []).filter((variant) => variant.is_active);
                return (
                  <div key={product.id}>
                    <CheckRow
                      label={product.name}
                      checked={has('productIds', product.id)}
                      onChange={(checked) => toggle('productIds', product.id, checked)}
                    />
                    {variants.map((variant) => (
                      <CheckRow
                        key={variant.id}
                        label={variant.name}
                        depth={1}
                        checked={has('variantIds', variant.id)}
                        onChange={(checked) => toggle('variantIds', variant.id, checked)}
                      />
                    ))}
                  </div>
                );
              })}
            {tab === 'exclude' && (
              <>
                {visibleCategories.map(({ category, depth }) => (
                  <CheckRow
                    key={`c-${category.id}`}
                    label={category.name}
                    depth={needle ? 0 : depth}
                    checked={has('excludeCategoryIds', category.id)}
                    onChange={(checked) => toggle('excludeCategoryIds', category.id, checked)}
                  />
                ))}
                <div className="my-2 border-t border-border" />
                {visibleProducts.map((product) => (
                  <CheckRow
                    key={`p-${product.id}`}
                    label={product.name}
                    checked={has('excludeProductIds', product.id)}
                    onChange={(checked) => toggle('excludeProductIds', product.id, checked)}
                  />
                ))}
              </>
            )}
            {((tab === 'categories' && visibleCategories.length === 0) ||
              (tab === 'products' && visibleProducts.length === 0)) && (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {tCommon('noResults')}
              </p>
            )}
          </div>
          <DialogFooter>
            {count > 0 && (
              <Button
                type="button"
                variant="outline"
                className="touch-target"
                onClick={() => onChange({})}
              >
                {tCommon('clear')}
              </Button>
            )}
            <Button type="button" className="touch-target" onClick={() => setOpen(false)}>
              {tCommon('done')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
