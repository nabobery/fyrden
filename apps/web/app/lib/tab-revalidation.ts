import type { ShouldRevalidateFunctionArgs } from "react-router";

export function revalidateTab({
  currentParams,
  nextParams,
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (
    currentParams.owner !== nextParams.owner ||
    currentParams.repo !== nextParams.repo ||
    currentParams.number !== nextParams.number
  )
    return true;
  if (formMethod && formMethod !== "GET") return defaultShouldRevalidate;
  return (
    currentUrl.pathname === nextUrl.pathname &&
    currentUrl.search === nextUrl.search &&
    defaultShouldRevalidate
  );
}
