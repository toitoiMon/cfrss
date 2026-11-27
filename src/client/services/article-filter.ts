import type { Route } from '../router';

export interface ArticleFilter { feedId: string | null; categoryId: string | null }
/** Desktop, mobile and reader navigation share the same precedence. */
export function filterFromRoute(route: Pick<Route, 'query'>): ArticleFilter {
  const feedId = route.query.subscription || null;
  return { feedId, categoryId: feedId ? null : route.query.category || null };
}
export function filterQuery(filter: ArticleFilter): string {
  const params = new URLSearchParams();
  if (filter.feedId) params.set('subscription', filter.feedId);
  else if (filter.categoryId) params.set('category', filter.categoryId);
  const query = params.toString();
  return query ? `?${query}` : '';
}
export function filterSelectionRoute(selection: string): string {
  const filter: ArticleFilter = { feedId: null, categoryId: null };
  if (selection.startsWith('cat:')) filter.categoryId = selection.slice(4);
  else if (selection.startsWith('feed:')) filter.feedId = selection.slice(5);
  return `/articles${filterQuery(filter)}`;
}
