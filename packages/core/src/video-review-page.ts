export function reviewPageHeader(title: string) {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>`;
}

export function embeddedReviewJson(value: unknown) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}
