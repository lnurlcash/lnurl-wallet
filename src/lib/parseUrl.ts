// Parses a URL and checks that its serialised form reads back, before any part
// of it is changed. Internal: not re-exported from index.ts.
export const parseReadableUrl = (input: string): URL => {
  const url = new URL(input)
  new URL(url.href)
  return url
}
