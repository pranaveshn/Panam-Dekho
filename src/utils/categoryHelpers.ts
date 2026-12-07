import { Category, CategoriesByType } from '../types';

/**
 * Returns pre-partitioned { income, expense } category buckets,
 * falling back to partitioning a flat array only when buckets aren't passed.
 */
export function resolveCategoriesByType(
  categories: Category[],
  categoriesByType?: CategoriesByType
): CategoriesByType {
  if (categoriesByType) return categoriesByType;
  return {
    income: categories.filter((c) => c && c.type === 'income'),
    expense: categories.filter((c) => c && c.type === 'expense'),
  };
}
