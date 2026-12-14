export type ClassValue = string | false | null | undefined

/** Tiny class-name joiner; avoids shipping clsx + tailwind-merge for this app. */
export function cn(...inputs: ClassValue[]): string {
  return inputs.filter(Boolean).join(' ')
}
