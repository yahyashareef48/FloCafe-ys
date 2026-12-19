import ExcelJS from 'exceljs';
import { toCsvRow } from '../lib/csv';
import {
  DAILY_SALES_OFFER_COLUMNS,
  DAILY_SALES_PAYMENT_COLUMNS,
  dailySalesItemColumns,
  dailySalesSummaryMetricRows,
  type DailySalesExportDataset,
  type DailySalesExportItemRow,
  type DailySalesItemColumn,
} from './daily-sales-export';

export type DailySalesExportFormat = 'xlsx' | 'csv';
export type DailySalesExportCsvPart = 'summary' | 'items' | 'payments' | 'offers';

const ITEM_COLUMN_WIDTHS: Record<DailySalesItemColumn, number> = {
  product_id: 18,
  product_name: 32,
  product_sku: 16,
  quantity: 12,
  gross_item_sales: 18,
  item_discounts: 16,
  offer_discounts: 16,
  manual_item_discounts: 22,
  net_item_sales: 16,
  tax_amount: 14,
  ingredient_cost: 16,
  profit: 16,
  margin_percent: 16,
  cost_status: 14,
};

const ITEM_MONEY_COLUMNS = new Set<DailySalesItemColumn>([
  'gross_item_sales',
  'item_discounts',
  'offer_discounts',
  'manual_item_discounts',
  'net_item_sales',
  'tax_amount',
]);

function itemCell(item: DailySalesExportItemRow, column: DailySalesItemColumn): string | number {
  return item[column] ?? '';
}

export function dailySalesExportFilename(
  businessDate: string,
  format: DailySalesExportFormat,
  part?: DailySalesExportCsvPart,
): string {
  if (format === 'xlsx') return `daily-sales-${businessDate}.xlsx`;
  if (part === 'summary') return `daily-sales-${businessDate}-summary.csv`;
  if (part === 'items') return `daily-sales-${businessDate}-items.csv`;
  if (part === 'payments') return `daily-sales-${businessDate}-payments.csv`;
  if (part === 'offers') return `daily-sales-${businessDate}-offers.csv`;
  throw new Error('CSV export requires part=summary, part=items, part=payments or part=offers');
}

function moneyNumFmt(fractionDigits: number): string {
  const zeros = '0'.repeat(Math.max(0, fractionDigits));
  return fractionDigits > 0 ? `#,##0.${zeros}` : '#,##0';
}

/**
 * Serializers only — no accounting math. Both formats read the same dataset.
 * Values stay numeric in XLSX; CSV uses ASCII '.' decimals for stable Sheets import.
 */
export async function serializeDailySalesExportXlsx(
  dataset: DailySalesExportDataset,
  options: { fractionDigits: number },
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const moneyFmt = moneyNumFmt(options.fractionDigits);

  const summarySheet = workbook.addWorksheet('Summary');
  summarySheet.columns = [
    { header: 'metric', key: 'metric', width: 28 },
    { header: 'value', key: 'value', width: 36 },
  ];
  summarySheet.getRow(1).font = { bold: true };
  summarySheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const row of dailySalesSummaryMetricRows(dataset.summary)) {
    const entry = summarySheet.addRow({ metric: row.metric, value: row.value });
    if (
      typeof row.value === 'number' &&
      !row.metric.endsWith('_count') &&
      !row.metric.endsWith('_percent')
    ) {
      entry.getCell('value').numFmt = moneyFmt;
    } else if (typeof row.value === 'number' && row.metric.endsWith('_percent')) {
      entry.getCell('value').numFmt = '0.00';
    }
  }

  const itemColumns = dailySalesItemColumns(dataset);
  const itemsSheet = workbook.addWorksheet('Items');
  itemsSheet.columns = itemColumns.map((column) => ({
    header: column,
    key: column,
    width: ITEM_COLUMN_WIDTHS[column],
  }));
  itemsSheet.getRow(1).font = { bold: true };
  itemsSheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const item of dataset.items) {
    const entry = itemsSheet.addRow(
      Object.fromEntries(itemColumns.map((column) => [column, itemCell(item, column)])),
    );
    entry.getCell('quantity').numFmt = '#,##0.###';
    for (const col of itemColumns) {
      if (ITEM_MONEY_COLUMNS.has(col)) entry.getCell(col).numFmt = moneyFmt;
    }
    if (typeof item.ingredient_cost === 'number') {
      entry.getCell('ingredient_cost').numFmt = moneyFmt;
    }
    if (typeof item.profit === 'number') {
      entry.getCell('profit').numFmt = moneyFmt;
    }
    if (typeof item.margin_percent === 'number') {
      entry.getCell('margin_percent').numFmt = '0.00';
    }
  }

  const paymentsSheet = workbook.addWorksheet('Payments');
  paymentsSheet.columns = [
    { header: 'bill_number', key: 'bill_number', width: 22 },
    { header: 'order_number', key: 'order_number', width: 22 },
    { header: 'payment_time', key: 'payment_time', width: 20 },
    { header: 'method', key: 'method', width: 18 },
    { header: 'amount', key: 'amount', width: 14 },
    { header: 'transaction_id', key: 'transaction_id', width: 28 },
  ];
  paymentsSheet.getRow(1).font = { bold: true };
  paymentsSheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const payment of dataset.payments) {
    const entry = paymentsSheet.addRow({ ...payment });
    entry.getCell('amount').numFmt = moneyFmt;
  }

  if (dataset.offers) {
    const offersSheet = workbook.addWorksheet('Offers');
    offersSheet.columns = [
      { header: 'offer_id', key: 'offer_id', width: 24 },
      { header: 'offer', key: 'offer', width: 32 },
      { header: 'applications', key: 'applications', width: 14 },
      { header: 'units', key: 'units', width: 12 },
      { header: 'discount', key: 'discount', width: 14 },
    ];
    offersSheet.getRow(1).font = { bold: true };
    offersSheet.views = [{ state: 'frozen', ySplit: 1 }];
    for (const offer of dataset.offers) {
      const entry = offersSheet.addRow({ ...offer });
      entry.getCell('units').numFmt = '#,##0.###';
      entry.getCell('discount').numFmt = moneyFmt;
    }
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export function serializeDailySalesExportCsv(
  dataset: DailySalesExportDataset,
  part: DailySalesExportCsvPart,
): string {
  const lines: string[] = [];
  if (part === 'summary') {
    lines.push(toCsvRow(['metric', 'value']));
    for (const row of dailySalesSummaryMetricRows(dataset.summary)) {
      lines.push(toCsvRow([row.metric, row.value]));
    }
  } else if (part === 'payments') {
    lines.push(toCsvRow([...DAILY_SALES_PAYMENT_COLUMNS]));
    for (const payment of dataset.payments) {
      lines.push(toCsvRow(DAILY_SALES_PAYMENT_COLUMNS.map((column) => payment[column])));
    }
  } else if (part === 'offers') {
    lines.push(toCsvRow([...DAILY_SALES_OFFER_COLUMNS]));
    for (const offer of dataset.offers ?? []) {
      lines.push(toCsvRow(DAILY_SALES_OFFER_COLUMNS.map((column) => offer[column])));
    }
  } else {
    const itemColumns = dailySalesItemColumns(dataset);
    lines.push(toCsvRow(itemColumns));
    for (const item of dataset.items) {
      lines.push(toCsvRow(itemColumns.map((column) => itemCell(item, column))));
    }
  }
  return lines.join('\n') + '\n';
}
