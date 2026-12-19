'use client';

import { createContext, useContext, useId, useMemo, useState, type ReactNode } from 'react';
import { Plus, X } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import TouchNumberPad, { CurrencyTouchNumberPad } from '@/components/pos/TouchNumberPad';
import { usePadOnlyAmountEntry } from '@/hooks/usePadOnlyAmountEntry';
import { useCurrencyUnitAdapter } from '@/hooks/useCurrencyUnitAdapter';
import { useAuthStore } from '@/store/auth';
import { cn } from '@/lib/utils';
import { displayToMinor, minorToDisplay, offerCurrencyDecimals } from '@/lib/offers';

/** True when the validation error points at `path` or something inside it. */
export function errorWithin(errorField: string | null, path: string): boolean {
  if (!errorField) return false;
  return (
    errorField === path || errorField.startsWith(`${path}.`) || errorField.startsWith(`${path}[`)
  );
}

export function FieldError({ show }: { show: boolean }) {
  const t = useTranslations('offers');
  if (!show) return null;
  return (
    <span role="alert" className="mt-1 block text-xs font-medium text-destructive">
      {t('fieldInvalid')}
    </span>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

export function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm text-foreground">
      <span>{label}</span>
      <input
        type="checkbox"
        role="switch"
        aria-checked={checked}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-6 w-6 shrink-0 accent-brand"
      />
    </label>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="flex flex-wrap overflow-hidden rounded-lg border border-border"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            'touch-target flex-1 px-3 text-sm font-medium transition-colors',
            value === option.value
              ? 'bg-brand text-white'
              : 'bg-card text-muted-foreground hover:bg-muted',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function ChoiceChip({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'touch-target rounded-full border px-4 text-sm font-medium transition-colors',
        selected
          ? 'border-brand bg-brand text-white'
          : 'border-border bg-card text-foreground hover:bg-muted',
      )}
    >
      {children}
    </button>
  );
}

// ── Numbers: on-screen pad on touch-only screens, never the system keyboard ──

const PadScope = createContext<{
  activeId: string | null;
  setActiveId: (id: string | null) => void;
} | null>(null);

/** One open number pad at a time inside the scope. */
export function NumberPadScope({ children }: { children: ReactNode }) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const value = useMemo(() => ({ activeId, setActiveId }), [activeId]);
  return <PadScope.Provider value={value}>{children}</PadScope.Provider>;
}

export type NumberFieldKind = 'money' | 'percent' | 'int';

function sanitize(raw: string, allowDecimal: boolean, maxDecimals: number): string {
  let out = '';
  let seenDot = false;
  let decimals = 0;
  for (const ch of raw.replace(',', '.')) {
    if (ch >= '0' && ch <= '9') {
      if (seenDot) {
        if (decimals >= maxDecimals) continue;
        decimals += 1;
      }
      out += ch;
    } else if (ch === '.' && allowDecimal && !seenDot && maxDecimals > 0) {
      seenDot = true;
      out += ch;
    }
  }
  return out;
}

export function useOfferMoney() {
  const currency = useAuthStore((s) => s.currentTenant?.currency ?? '');
  const adapter = useCurrencyUnitAdapter();
  const decimals = offerCurrencyDecimals(currency);
  return { adapter, decimals };
}

export function OfferNumberField({
  label,
  value,
  onChange,
  kind,
  max,
  invalid = false,
  className,
}: {
  label: string;
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  kind: NumberFieldKind;
  max?: number;
  invalid?: boolean;
  className?: string;
}) {
  const tPos = useTranslations('pos');
  const tCommon = useTranslations('common');
  const padOnly = usePadOnlyAmountEntry();
  const scope = useContext(PadScope);
  const id = useId();
  const { adapter, decimals } = useOfferMoney();
  const maxDecimals = kind === 'money' ? adapter.maxDecimals : kind === 'percent' ? 4 : 0;

  const toText = (next: number | undefined) => {
    if (next === undefined || !Number.isFinite(next)) return '';
    if (kind === 'money') return adapter.formatInput(minorToDisplay(next, decimals, adapter));
    return String(next);
  };
  // While the field is being edited it shows what was typed ("12."), otherwise the stored value.
  const [draftText, setDraftText] = useState('');
  const [focused, setFocused] = useState(false);
  const padOpen = padOnly && scope?.activeId === id;
  const text = focused || padOpen ? draftText : toText(value);

  const commit = (raw: string) => {
    const clean = sanitize(raw, kind !== 'int', maxDecimals);
    setDraftText(clean);
    if (clean === '' || clean === '.') {
      onChange(undefined);
      return;
    }
    if (kind === 'money') {
      onChange(displayToMinor(clean, decimals, adapter) ?? undefined);
      return;
    }
    const parsed = Number(clean);
    onChange(Number.isFinite(parsed) ? parsed : undefined);
  };

  const padProps = {
    value: text,
    onChange: commit,
    ariaLabel: tPos('numericKeypad'),
    clearLabel: tPos('clearAmount'),
    backspaceLabel: tPos('backspaceAmount'),
    max,
  };

  return (
    <div className={className}>
      <label className="block">
        <span className="text-sm text-muted-foreground">{label}</span>
        <input
          type="text"
          inputMode="none"
          readOnly={padOnly}
          value={text}
          aria-invalid={invalid || undefined}
          onFocus={() => {
            if (!padOpen) setDraftText(toText(value));
            setFocused(true);
            scope?.setActiveId(id);
          }}
          onBlur={() => setFocused(false)}
          onChange={(event) => commit(event.target.value)}
          className={cn(
            'mt-1 w-full min-h-11 rounded-lg border bg-background px-3 py-2 text-sm tabular-nums outline-none focus:ring-2 focus:ring-brand',
            invalid ? 'border-destructive' : 'border-border',
          )}
        />
      </label>
      <FieldError show={invalid} />
      {padOpen && (
        <div className="mt-2 space-y-2">
          {kind === 'money' ? (
            <CurrencyTouchNumberPad
              {...padProps}
              currencyMaxDecimals={adapter.maxDecimals}
              amountTarget="payment"
              discountType="amount"
            />
          ) : (
            <TouchNumberPad {...padProps} allowDecimal={kind === 'percent'} />
          )}
          <Button
            type="button"
            variant="outline"
            className="touch-target w-full"
            onClick={() => scope?.setActiveId(null)}
          >
            {tCommon('done')}
          </Button>
        </div>
      )}
    </div>
  );
}

// ── Text entry happens in a dialog so the keyboard never squashes the form ──

export function TextEntryDialog({
  open,
  title,
  initialValue = '',
  maxLength,
  onSubmit,
  onClose,
}: {
  open: boolean;
  title: string;
  initialValue?: string;
  maxLength?: number;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <TextEntryForm
          initialValue={initialValue}
          maxLength={maxLength}
          onSubmit={onSubmit}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}

/** Mounted with the dialog content, so every opening starts from `initialValue`. */
function TextEntryForm({
  initialValue,
  maxLength,
  onSubmit,
  onClose,
}: {
  initialValue: string;
  maxLength?: number;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const tCommon = useTranslations('common');
  const [value, setValue] = useState(initialValue);
  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    onSubmit(trimmed);
    onClose();
  };
  return (
    <>
      <input
        autoFocus
        value={value}
        maxLength={maxLength}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') submit();
        }}
        className="w-full min-h-11 rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand"
      />
      <DialogFooter>
        <Button type="button" variant="outline" className="touch-target" onClick={onClose}>
          {tCommon('cancel')}
        </Button>
        <Button type="button" className="touch-target" disabled={!value.trim()} onClick={submit}>
          {tCommon('done')}
        </Button>
      </DialogFooter>
    </>
  );
}

export function ChipListField({
  label,
  values,
  onChange,
  renderValue,
  invalid = false,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  renderValue?: (value: string) => string;
  invalid?: boolean;
}) {
  const tCommon = useTranslations('common');
  const [adding, setAdding] = useState(false);
  return (
    <div>
      <span className="text-sm text-muted-foreground">{label}</span>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {values.map((value) => (
          <span
            key={value}
            className="inline-flex min-h-11 items-center gap-1 rounded-full border border-border bg-muted ps-3 text-sm"
          >
            {renderValue ? renderValue(value) : value}
            <button
              type="button"
              aria-label={tCommon('remove')}
              onClick={() => onChange(values.filter((candidate) => candidate !== value))}
              className="touch-target rounded-full text-muted-foreground hover:text-foreground"
            >
              <X size={14} />
            </button>
          </span>
        ))}
        <Button
          type="button"
          variant="outline"
          className="touch-target"
          onClick={() => setAdding(true)}
        >
          <Plus size={14} className="me-1" />
          {tCommon('add')}
        </Button>
      </div>
      <FieldError show={invalid} />
      <TextEntryDialog
        open={adding}
        title={label}
        maxLength={128}
        onClose={() => setAdding(false)}
        onSubmit={(value) => {
          const next = value.toLowerCase();
          if (!values.includes(next)) onChange([...values, next]);
        }}
      />
    </div>
  );
}
