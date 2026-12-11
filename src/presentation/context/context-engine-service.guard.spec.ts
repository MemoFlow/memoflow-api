import {
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ContextEngineServiceGuard } from './context-engine-service.guard';

const KEY = 'k'.repeat(40);

function run(key: string | undefined, authorization?: string): boolean {
  const guard = new ContextEngineServiceGuard({
    get: () => key,
  } as unknown as ConfigService);
  const ctx = {
    switchToHttp: () => ({
      getRequest: () => ({ headers: { authorization } }),
    }),
  } as unknown as ExecutionContext;
  return guard.canActivate(ctx);
}

describe('ContextEngineServiceGuard', () => {
  it('passes with the matching bearer key', () => {
    expect(run(KEY, `Bearer ${KEY}`)).toBe(true);
  });

  it('trims whitespace around the configured key', () => {
    expect(run(`  ${KEY}\n`, `Bearer ${KEY}`)).toBe(true);
  });

  it('503s when the key is not configured, even with a header', () => {
    expect(() => run(undefined, `Bearer ${KEY}`)).toThrow(
      ServiceUnavailableException,
    );
    expect(() => run('', 'Bearer x')).toThrow(ServiceUnavailableException);
  });

  it.each([
    ['missing header', undefined],
    ['wrong scheme', `Basic ${KEY}`],
    ['wrong key', `Bearer ${'z'.repeat(40)}`],
    ['shorter key', 'Bearer short'],
    ['empty bearer', 'Bearer '],
  ])('401s on %s', (_label, header) => {
    expect(() => run(KEY, header)).toThrow(UnauthorizedException);
  });
});
