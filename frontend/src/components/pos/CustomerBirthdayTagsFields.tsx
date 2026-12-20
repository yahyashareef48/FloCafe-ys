'use client';

import { useId } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { useFormatNumber } from '@/hooks/useFormatNumber';
import {
  BIRTHDAY_DAYS,
  BIRTHDAY_MONTHS,
  DAYS_IN_MONTH,
  type BirthdayTagsDraft,
} from '@/lib/customer-profile';

const fieldClass =
  'min-h-11 px-3 py-2 text-sm border border-border rounded-lg bg-background focus:ring-2 focus:ring-brand focus:border-brand outline-none';

export default function CustomerBirthdayTagsFields({
  value,
  onChange,
}: {
  value: BirthdayTagsDraft;
  onChange: (value: BirthdayTagsDraft) => void;
}) {
  const tCustomer = useTranslations('customer');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const fmtNum = useFormatNumber();
  const hintId = useId();
  const monthName = (month: string) =>
    new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(
      new Date(Date.UTC(2024, Number(month) - 1, 1)),
    );
  const maxDay = value.birthdayMonth ? DAYS_IN_MONTH[Number(value.birthdayMonth) - 1] : 31;

  return (
    <>
      <fieldset>
        <legend className="block text-xs font-medium text-muted-foreground mb-1">
          {`${tCustomer('birthday')} (${tCommon('optional')})`}
        </legend>
        <div className="flex gap-2">
          <select
            aria-label={tCustomer('birthdayMonth')}
            value={value.birthdayMonth}
            onChange={(e) => {
              const birthdayMonth = e.target.value;
              const days = birthdayMonth ? DAYS_IN_MONTH[Number(birthdayMonth) - 1] : 31;
              onChange({
                ...value,
                birthdayMonth,
                birthdayDay: Number(value.birthdayDay) > days ? '' : value.birthdayDay,
              });
            }}
            className={`flex-1 ${fieldClass}`}
          >
            <option value="">{tCustomer('birthdayMonth')}</option>
            {BIRTHDAY_MONTHS.map((month) => (
              <option key={month} value={month}>
                {monthName(month)}
              </option>
            ))}
          </select>
          <select
            aria-label={tCustomer('birthdayDay')}
            value={value.birthdayDay}
            onChange={(e) => onChange({ ...value, birthdayDay: e.target.value })}
            className={`w-24 ${fieldClass}`}
          >
            <option value="">{tCustomer('birthdayDay')}</option>
            {BIRTHDAY_DAYS.slice(0, maxDay).map((day) => (
              <option key={day} value={day}>
                {fmtNum(Number(day))}
              </option>
            ))}
          </select>
        </div>
      </fieldset>
      <div>
        <input
          type="text"
          aria-label={tCustomer('tags')}
          aria-describedby={hintId}
          placeholder={`${tCustomer('tags')} (${tCommon('optional')})`}
          value={value.tags}
          onChange={(e) => onChange({ ...value, tags: e.target.value })}
          className={`w-full ${fieldClass}`}
        />
        <p id={hintId} className="mt-1 text-xs text-muted-foreground">
          {tCustomer('tagsHint')}
        </p>
      </div>
    </>
  );
}
