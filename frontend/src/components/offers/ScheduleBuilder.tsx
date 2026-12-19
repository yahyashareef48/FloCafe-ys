'use client';

import { Plus, Trash2, X } from 'lucide-react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  MAX_SCHEDULE_WINDOWS,
  WEEKDAY_DISPLAY_ORDER,
  parseTimeOfDay,
  summarizeSchedule,
  weekdayShortName,
  type OfferSchedule,
  type OfferTimeWindow,
  type Weekday,
} from '@/lib/offers';
import { FieldError, errorWithin } from './fields';

export function useScheduleSummary() {
  const t = useTranslations('offers');
  const locale = useLocale();
  return (schedule: OfferSchedule) =>
    summarizeSchedule(schedule, {
      locale,
      everyDay: t('everyDay'),
      always: t('always'),
      fromDate: (date) => t('fromDate', { date }),
      untilDate: (date) => t('untilDate', { date }),
    });
}

const inputClass =
  'mt-1 w-full min-h-11 rounded-lg border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

export function ScheduleBuilder({
  schedule,
  onChange,
  errorField,
}: {
  schedule: OfferSchedule;
  onChange: (schedule: OfferSchedule) => void;
  errorField: string | null;
}) {
  const t = useTranslations('offers');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const summary = useScheduleSummary();

  const setDate = (key: 'dateFrom' | 'dateTo', value: string) => {
    const next: OfferSchedule = { ...schedule };
    if (value) next[key] = value;
    else delete next[key];
    onChange(next);
  };
  const setWindow = (index: number, window: OfferTimeWindow) =>
    onChange({
      ...schedule,
      windows: schedule.windows.map((candidate, i) => (i === index ? window : candidate)),
    });
  const addWindow = () => {
    const last = schedule.windows[schedule.windows.length - 1];
    const days: Weekday[] = last ? [...last.days] : [1, 2, 3, 4, 5];
    onChange({
      ...schedule,
      windows: [...schedule.windows, { days, start: '16:00', end: '18:00' }],
    });
  };

  return (
    <div className="space-y-4">
      <p
        className="rounded-lg bg-brand-light px-3 py-2 text-sm font-medium text-brand dark:text-indigo-300"
        aria-live="polite"
        data-testid="offer-schedule-summary"
      >
        {summary(schedule)}
      </p>

      <div className="grid grid-cols-2 gap-3">
        {(['dateFrom', 'dateTo'] as const).map((key) => {
          const invalid = errorWithin(errorField, `schedule.${key}`);
          return (
            <div key={key}>
              <div className="flex items-end gap-1">
                <label className="block min-w-0 flex-1">
                  <span className="text-sm text-muted-foreground">
                    {key === 'dateFrom' ? t('startDate') : t('endDate')}
                  </span>
                  <input
                    type="date"
                    value={schedule[key] ?? ''}
                    onChange={(event) => setDate(key, event.target.value)}
                    className={cn(inputClass, invalid ? 'border-destructive' : 'border-border')}
                  />
                </label>
                {schedule[key] && (
                  <button
                    type="button"
                    aria-label={tCommon('clear')}
                    onClick={() => setDate(key, '')}
                    className="touch-target rounded-lg text-muted-foreground hover:bg-muted"
                  >
                    <X size={16} />
                  </button>
                )}
              </div>
              <FieldError show={invalid} />
            </div>
          );
        })}
      </div>

      {schedule.windows.map((window, index) => {
        const path = `schedule.windows[${index}]`;
        const start = parseTimeOfDay(window.start);
        const end = parseTimeOfDay(window.end);
        const overnight = start !== null && end !== null && end < start;
        return (
          <div
            key={index}
            className={cn(
              'space-y-3 rounded-lg border p-3',
              errorWithin(errorField, path) ? 'border-destructive' : 'border-border',
            )}
          >
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('when')}>
              {WEEKDAY_DISPLAY_ORDER.map((day) => {
                const selected = window.days.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    aria-pressed={selected}
                    onClick={() =>
                      setWindow(index, {
                        ...window,
                        days: selected
                          ? window.days.filter((candidate) => candidate !== day)
                          : [...window.days, day],
                      })
                    }
                    className={cn(
                      'touch-target rounded-lg border px-2 text-sm font-medium',
                      selected
                        ? 'border-brand bg-brand text-white'
                        : 'border-border bg-card text-foreground hover:bg-muted',
                    )}
                  >
                    {weekdayShortName(day, locale)}
                  </button>
                );
              })}
            </div>
            <div className="flex items-end gap-3">
              <label className="block flex-1">
                <span className="text-sm text-muted-foreground">{t('startTime')}</span>
                <input
                  type="time"
                  step={60}
                  value={window.start}
                  onChange={(event) => setWindow(index, { ...window, start: event.target.value })}
                  className={cn(inputClass, 'border-border')}
                />
              </label>
              <label className="block flex-1">
                <span className="text-sm text-muted-foreground">{t('endTime')}</span>
                <input
                  type="time"
                  step={60}
                  value={window.end}
                  onChange={(event) => setWindow(index, { ...window, end: event.target.value })}
                  className={cn(inputClass, 'border-border')}
                />
              </label>
              <Button
                type="button"
                variant="ghost"
                className="touch-target"
                aria-label={tCommon('remove')}
                onClick={() =>
                  onChange({
                    ...schedule,
                    windows: schedule.windows.filter((_, i) => i !== index),
                  })
                }
              >
                <Trash2 size={16} />
              </Button>
            </div>
            {overnight && <p className="text-xs text-muted-foreground">{t('endsNextDay')}</p>}
            <FieldError show={errorWithin(errorField, path)} />
          </div>
        );
      })}

      <FieldError show={errorField === 'schedule.windows' || errorField === 'schedule'} />
      {schedule.windows.length < MAX_SCHEDULE_WINDOWS && (
        <Button type="button" variant="outline" className="touch-target w-full" onClick={addWindow}>
          <Plus size={14} className="me-1" />
          {t('addTime')}
        </Button>
      )}
    </div>
  );
}
