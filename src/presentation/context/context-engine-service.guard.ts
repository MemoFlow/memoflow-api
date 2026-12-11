import { createHash, timingSafeEqual } from 'crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

const sha256 = (value: string): Buffer =>
  createHash('sha256').update(value).digest();

/**
 * Service-to-service auth for the context engine's tool-gateway calls:
 * `Authorization: Bearer <CONTEXT_ENGINE_SERVICE_KEY>`. Not a user JWT — a
 * user token alone never passes. Both sides are hashed first so the compared
 * buffers are always equal length (no length leak) and the compare is
 * constant-time. 503 while the key is unset, so the endpoints are closed
 * rather than open by default.
 */
@Injectable()
export class ContextEngineServiceGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const key = this.config.get<string>('CONTEXT_ENGINE_SERVICE_KEY')?.trim();
    if (!key) {
      throw new ServiceUnavailableException(
        'The context engine tool gateway is not configured',
      );
    }

    const header = context.switchToHttp().getRequest<Request>()
      .headers.authorization;
    const match =
      typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header) : null;
    if (!match || !timingSafeEqual(sha256(match[1].trim()), sha256(key))) {
      throw new UnauthorizedException('Invalid service key');
    }
    return true;
  }
}
