import { describe, expect, it, vi } from 'vitest';
import { componentVersionNote, confirmUpgradeBeforeAdd, type LibraryVersionStatus } from './libraryVersion';

const status: LibraryVersionStatus = {
  package: 'dagster-community-components',
  installed: '0.10.240',
  latest: '0.10.248',
  upgrade_available: true,
  needs_upgrade: ['new_thing', 'fresh_off_main'],
  unreleased: ['fresh_off_main'],
  added_in: { new_thing: '0.10.243' },
  releases: [],
  releases_complete: true,
  offline: false,
  pin: null,
};

describe('componentVersionNote', () => {
  it('names the release that added a component the project lacks', () => {
    const n = componentVersionNote(status, 'new_thing');
    expect(n?.kind).toBe('upgrade');
    expect(n?.label).toBe('Needs v0.10.243');
    expect(n?.explanation).toContain('v0.10.240');
  });
  it('marks catalog components no release has yet', () => {
    expect(componentVersionNote(status, 'fresh_off_main')?.kind).toBe('unreleased');
  });
  it('has nothing to say about usable components or without status', () => {
    expect(componentVersionNote(status, 'csv_ingest')).toBeNull();
    expect(componentVersionNote(null, 'new_thing')).toBeNull();
  });
});

describe('confirmUpgradeBeforeAdd', () => {
  it('adds upgrade_package only when the user agrees', async () => {
    const info = vi.fn();
    expect(await confirmUpgradeBeforeAdd(status, 'new_thing', 'New', async () => true, info)).toEqual({ upgrade_package: true });
    expect(await confirmUpgradeBeforeAdd(status, 'new_thing', 'New', async () => false, info)).toBeNull();
    expect(await confirmUpgradeBeforeAdd(status, 'csv_ingest', 'CSV', async () => false, info)).toEqual({});
  });
  it('does not offer an upgrade for an unreleased component', async () => {
    const confirm = vi.fn();
    const info = vi.fn();
    expect(await confirmUpgradeBeforeAdd(status, 'fresh_off_main', 'Fresh', confirm, info)).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalled();
  });
});
