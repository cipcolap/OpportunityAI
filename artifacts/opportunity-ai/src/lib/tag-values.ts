export function tagDraftToValues(draft: string): string[] {
  return draft.split(',');
}

export function commitTagValues(values: string[]): string[] {
  return values.map(value => value.trim()).filter(Boolean);
}
