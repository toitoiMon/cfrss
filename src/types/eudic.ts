/** Safe, public projections of personal French study-list records. */
export interface EudicCategory { id: string; name: string; language: 'fr' }
export interface EudicWord {
  word: string;
  exp?: string;
  context_line?: string;
  category_ids?: string[];
  star?: number;
}
export interface EudicAddInput { word: string; categoryId: string; contextLine: string }
export interface EudicAddResult { status: 'added' | 'duplicate'; word: EudicWord | null }
