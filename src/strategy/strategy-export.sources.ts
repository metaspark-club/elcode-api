import { factSourceLocator } from '../knowledge/fact-source.js';
import type { FactSourceLocator } from '../knowledge/fact-source.js';

export type FactSourceLocators = Record<string, FactSourceLocator>;

/** Carry forward reserved locators on legacy facts. Evidence facts already expose their locator. */
export function factSourceLocators(
  facts: readonly { id: string; source: 'user_statement' | 'evidence'; sourceLocator: unknown }[],
): FactSourceLocators {
  return Object.fromEntries(
    facts.flatMap(({ id, source, sourceLocator }) => {
      if (source === 'evidence') return [];
      const locator = factSourceLocator.safeParse(sourceLocator);
      return locator.success ? [[id, locator.data]] : [];
    }),
  );
}
