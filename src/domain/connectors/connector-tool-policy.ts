import { ConnectorProvider } from './connector-provider';

/**
 * Gathering context must never write to a user's accounts, so a connector
 * tool is allowed only if it is demonstrably read-only. There is no
 * hand-written slug allowlist (it would rot as providers add tools); the
 * policy is rule based:
 *
 *  (a) the slug's toolkit prefix matches the provider (`GITHUB_...`),
 *  (b) the first token after the prefix is a read verb (GET, LIST, ...) and
 *      no `_`-separated token of the slug is a write verb, and
 *  (c) when the provider's metadata carries a read-only hint, it must not
 *      say the tool is non-read-only.
 *
 * Rule (b) is deliberately conservative: a read tool whose name happens to
 * contain a write verb token is dropped rather than risking a write.
 */
export const WRITE_VERB_TOKENS: ReadonlySet<string> = new Set([
  'CREATE',
  'UPDATE',
  'DELETE',
  'ADD',
  'REMOVE',
  'ARCHIVE',
  'MOVE',
  'SEND',
  'POST',
  'MERGE',
  'EDIT',
  'SET',
  'INVITE',
  'COPY',
  'CLOSE',
  'REOPEN',
  'LOCK',
  'UNLOCK',
  'STAR',
  'FORK',
  'TRANSFER',
  'REPLACE',
  'UPLOAD',
  'APPEND',
  'INSERT',
  'PATCH',
  'PUT',
  'ASSIGN',
  'COMMENT',
  'REACT',
  'SUBSCRIBE',
  'CONVERT',
  'MARK',
  'DISMISS',
  'APPROVE',
  'DISPATCH',
  'RERUN',
  'CANCEL',
  'ENABLE',
  'DISABLE',
  'RENAME',
  'RESTORE',
  'UNSTAR',
  'DUPLICATE',
  'TRASH',
  'REPLY',
  'MODIFY',
  'PUBLISH',
  'REVOKE',
  'UNSUBSCRIBE',
  'TRIGGER',
  'RUN',
  'EXECUTE',
  'SYNC',
  'PIN',
  'UNPIN',
  'REQUEST',
  'UNFOLLOW',
  'FOLLOW',
  'SHARE',
]);

/** The first token after the provider prefix must be one of these. */
export const READ_VERB_TOKENS: ReadonlySet<string> = new Set([
  'GET',
  'LIST',
  'SEARCH',
  'FIND',
  'FETCH',
  'RETRIEVE',
  'READ',
  'QUERY',
  'LOOKUP',
  'DESCRIBE',
  'COUNT',
  'CHECK',
]);

export interface ConnectorToolPolicyInput {
  provider: ConnectorProvider;
  slug: string;
  /**
   * The provider's own read-only hint, when its metadata exposes one:
   * `false` = explicitly not read-only, `true` = read-only, `undefined` =
   * no hint available.
   */
  readOnlyHint?: boolean;
}

export function isReadOnlyConnectorTool(
  input: ConnectorToolPolicyInput,
): boolean {
  const slug = input.slug.toUpperCase();
  const tokens = slug.split('_').filter((t) => t.length > 0);
  const prefix = input.provider.toUpperCase();

  // (a) toolkit prefix must be the provider, with at least one more token.
  if (tokens.length < 2 || tokens[0] !== prefix) return false;
  // (b) positive rule: must start with a read verb, and carry no write verb.
  if (!READ_VERB_TOKENS.has(tokens[1])) return false;
  if (tokens.slice(1).some((t) => WRITE_VERB_TOKENS.has(t))) return false;
  // (c) an explicit non-read-only hint vetoes the tool.
  if (input.readOnlyHint === false) return false;
  return true;
}
