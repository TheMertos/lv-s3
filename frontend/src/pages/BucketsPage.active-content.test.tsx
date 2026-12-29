import { BucketsPage } from '@/pages/BucketsPage';
import { withI18n } from '@/test/i18n-wrapper';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const loadBuckets = vi.fn();
let rows: { name: string; publicRead: boolean; encryptAtRest: boolean; allowActiveContentInline?: boolean }[] = [];

vi.mock('@/context/auth-context', () => ({
  useAuth: () => ({
    token: 'test-token',
    buckets: rows,
    bucketsLoading: false,
    bucketsError: '',
    loadBuckets,
  }),
}));

const setBucketActiveContentInline = vi.fn();
vi.mock('@/api/admin', () => ({
  setBucketPublic: vi.fn(),
  setBucketActiveContentInline: (...a: unknown[]) => setBucketActiveContentInline(...a),
  createBucketAdmin: vi.fn(),
  deleteBucketAdmin: vi.fn(),
}));

describe('BucketsPage: inline active content switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadBuckets.mockResolvedValue(undefined);
    setBucketActiveContentInline.mockResolvedValue({ name: 'site', allowActiveContentInline: true });
    rows = [
      { name: 'site', publicRead: true, encryptAtRest: false, allowActiveContentInline: false },
      { name: 'vault', publicRead: false, encryptAtRest: true, allowActiveContentInline: true },
    ];
  });

  const rowOf = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;
  const toggleOf = (name: string) =>
    within(rowOf(name)).getByRole('checkbox', { name: /inline/i }) as HTMLInputElement;

  it('shows a column for the switch and the current value of every bucket', () => {
    render(withI18n(<BucketsPage />));
    expect(screen.getByRole('columnheader', { name: /inline/i })).toBeInTheDocument();
    expect(toggleOf('site').checked).toBe(false);
    expect(toggleOf('vault').checked).toBe(true);
  });

  it('treats a missing value (older API) as off', () => {
    rows = [{ name: 'legacy', publicRead: false, encryptAtRest: false }];
    render(withI18n(<BucketsPage />));
    expect(toggleOf('legacy').checked).toBe(false);
  });

  it('turning it on calls the admin API with the bucket and the new value, then reloads the list', async () => {
    render(withI18n(<BucketsPage />));
    fireEvent.click(toggleOf('site'));
    await waitFor(() => expect(setBucketActiveContentInline).toHaveBeenCalledWith('test-token', 'site', true));
    await waitFor(() => expect(loadBuckets).toHaveBeenCalled());
    expect(await screen.findByText('Updated inline display for site')).toBeInTheDocument();
  });

  it('turning it off sends false', async () => {
    render(withI18n(<BucketsPage />));
    fireEvent.click(toggleOf('vault'));
    await waitFor(() => expect(setBucketActiveContentInline).toHaveBeenCalledWith('test-token', 'vault', false));
  });

  it('a failing update shows the error, does not reload as if it had worked, and keeps the page usable', async () => {
    setBucketActiveContentInline.mockRejectedValueOnce(new Error('Update failed'));
    render(withI18n(<BucketsPage />));
    fireEvent.click(toggleOf('site'));
    expect(await screen.findByText(/Update failed/)).toBeInTheDocument();
    expect(loadBuckets).not.toHaveBeenCalled();
    expect(toggleOf('site')).toBeEnabled();
  });

  it('explains the risk next to the switch (the sandbox rule is lifted for this bucket)', () => {
    render(withI18n(<BucketsPage />));
    expect(screen.getByText(/only.*(own origin|dedicated origin|no cookies)/i)).toBeInTheDocument();
  });

  it('is independent of encryption: available for an encrypted bucket', () => {
    render(withI18n(<BucketsPage />));
    expect(toggleOf('vault')).toBeEnabled();
  });
});
