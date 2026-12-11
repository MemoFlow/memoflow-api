import { ConnectorProvider } from './connector-provider';
import { isReadOnlyConnectorTool } from './connector-tool-policy';

const github = ConnectorProvider.Github;

describe('isReadOnlyConnectorTool', () => {
  it.each([
    'GITHUB_GET_A_REPOSITORY',
    'GITHUB_LIST_COMMITS',
    'GITHUB_LIST_STARRED_REPOSITORIES',
  ])('allows read tool %s', (slug) => {
    expect(isReadOnlyConnectorTool({ provider: github, slug })).toBe(true);
  });

  it.each([
    'GITHUB_CREATE_AN_ISSUE',
    'GITHUB_STAR_A_REPOSITORY',
    'GITHUB_MERGE_A_PULL_REQUEST',
    'GITHUB_DELETE_A_BRANCH',
    'GITHUB_ISSUES_ADD_LABELS',
    'GITHUB_UNSTAR_A_REPOSITORY_FOR_THE_AUTHENTICATED_USER',
    'NOTION_DUPLICATE_PAGE',
    'GITHUB_CHECK_RUN_CREATE',
    'GITHUB_GET_AND_DELETE_BRANCH',
    'GITHUB_RERUN_A_WORKFLOW',
    'GITHUB_FOO_BAR',
  ])('rejects write tool %s', (slug) => {
    expect(isReadOnlyConnectorTool({ provider: github, slug })).toBe(false);
  });

  it('allows TRELLO_GET_BOARDS_BY_ID_BOARD for trello', () => {
    expect(
      isReadOnlyConnectorTool({
        provider: ConnectorProvider.Trello,
        slug: 'TRELLO_GET_BOARDS_BY_ID_BOARD',
      }),
    ).toBe(true);
  });

  it('rejects a write tool of its own provider (notion)', () => {
    expect(
      isReadOnlyConnectorTool({
        provider: ConnectorProvider.Notion,
        slug: 'NOTION_DUPLICATE_PAGE',
      }),
    ).toBe(false);
    expect(
      isReadOnlyConnectorTool({
        provider: ConnectorProvider.Notion,
        slug: 'NOTION_FETCH_DATA',
      }),
    ).toBe(true);
  });

  it('requires the toolkit prefix to match the provider', () => {
    expect(
      isReadOnlyConnectorTool({ provider: github, slug: 'TRELLO_GET_BOARDS' }),
    ).toBe(false);
    expect(
      isReadOnlyConnectorTool({ provider: github, slug: 'GITHUBX_GET_A' }),
    ).toBe(false);
    expect(isReadOnlyConnectorTool({ provider: github, slug: 'GITHUB' })).toBe(
      false,
    );
  });

  it('lets an explicit non-read-only hint veto, but not a missing one', () => {
    const slug = 'GITHUB_GET_A_REPOSITORY';
    expect(
      isReadOnlyConnectorTool({ provider: github, slug, readOnlyHint: false }),
    ).toBe(false);
    expect(
      isReadOnlyConnectorTool({ provider: github, slug, readOnlyHint: true }),
    ).toBe(true);
    expect(isReadOnlyConnectorTool({ provider: github, slug })).toBe(true);
  });
});
