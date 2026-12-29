import { AuthLockout } from './auth-lockout';

describe('AuthLockout', () => {
  let now = 0;
  const mk = (
    over: Partial<ConstructorParameters<typeof AuthLockout>[0]> = {},
  ) => new AuthLockout({ limit: 3, windowSec: 60, clock: () => now, ...over });
  beforeEach(() => {
    now = 1_000_000;
  });

  it('is not locked before the limit', () => {
    const l = mk();
    l.recordFailure('1.1.1.1');
    l.recordFailure('1.1.1.1');
    expect(l.isLocked('1.1.1.1')).toBe(false);
  });

  it('locks at the limit and reports the transition once', () => {
    const l = mk();
    expect(l.recordFailure('a').justLocked).toBe(false);
    expect(l.recordFailure('a').justLocked).toBe(false);
    expect(l.recordFailure('a').justLocked).toBe(true);
    expect(l.recordFailure('a').justLocked).toBe(false);
    expect(l.isLocked('a')).toBe(true);
  });

  it('is per address', () => {
    const l = mk();
    for (let i = 0; i < 3; i++) l.recordFailure('a');
    expect(l.isLocked('a')).toBe(true);
    expect(l.isLocked('b')).toBe(false);
  });

  it('unlocks when the window ends', () => {
    const l = mk();
    for (let i = 0; i < 3; i++) l.recordFailure('a');
    now += 60_001;
    expect(l.isLocked('a')).toBe(false);
  });

  it('memory is bounded by maxKeys', () => {
    const l = mk({ maxKeys: 50 });
    for (let i = 0; i < 5000; i++) l.recordFailure(`ip-${i}`);
    expect(l.size()).toBeLessThanOrEqual(50);
  });

  it('a flood of distinct addresses cannot evict a locked one while it is locked', () => {
    const l = mk({ maxKeys: 10 });
    for (let i = 0; i < 3; i++) l.recordFailure('attacker');
    for (let i = 0; i < 500; i++) l.recordFailure(`other-${i}`);
    expect(l.isLocked('attacker')).toBe(true);
  });
});
