/** Whether the account just paid for Plus at Polar, whose page led back here. */
export function boughtPlus(search: string): boolean {
  return new URLSearchParams(search).get("bought") === "plus";
}
