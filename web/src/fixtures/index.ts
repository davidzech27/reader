import type { ReaderDocument } from '../../../shared/contracts.ts';
import { longform } from './longform.ts';
import { dark } from './dark.ts';
import { short } from './short.ts';

export { longform, dark, short };

export const fixtures: Record<string, ReaderDocument> = { longform, dark, short };
export type FixtureName = keyof typeof fixtures;
