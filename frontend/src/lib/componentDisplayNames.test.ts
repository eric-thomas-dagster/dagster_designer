import { describe, expect, it } from 'vitest';
import { assetNameFromPath, displayNameFor, rememberDisplayName } from './componentDisplayNames';

describe('componentDisplayNames', () => {
  it('remembers names by class name', () => {
    rememberDisplayName('dagster_community_components.DataframeFromCsvComponent', 'CSV File');
    expect(displayNameFor('other.pkg.DataframeFromCsvComponent')).toBe('CSV File');
    expect(displayNameFor('x.Unknown')).toBeUndefined();
  });
  it('turns a file path into a data name', () => {
    expect(assetNameFromPath('C:\\data\\Sales 2024.csv')).toBe('sales_2024');
    expect(assetNameFromPath('/home/me/orders.CSV')).toBe('orders');
    expect(assetNameFromPath('2024-report.xlsx')).toBe('file_2024_report');
    expect(assetNameFromPath('${DATA_DIR}/file.csv')).toBe('');
    expect(assetNameFromPath('')).toBe('');
    expect(assetNameFromPath('/Users/me/Caf\u00e9 orders.xlsx')).toBe('cafe_orders');
    expect(assetNameFromPath('/Users/me/Cafe\u0301 orders.xlsx')).toBe('cafe_orders'); // how a Mac may spell it
  });
});
