// Listas y concordancia para los mensajes que ve el usuario: «falta un dato»
// pero «faltan dos datos», y «A, B y C» (con «y» antes del último).

/** ["a"] → "a" · ["a", "b"] → "a y b" · ["a", "b", "c"] → "a, b y c" */
export function joinSpanish(items: readonly string[]): string {
  const list = items.filter((item) => item.trim() !== "");
  if (list.length <= 1) return list.join("");
  return `${list.slice(0, -1).join(", ")} y ${list[list.length - 1]}`;
}

/** El verbo concuerda con la cantidad: «falta» con uno, «faltan» con varios. */
export function singularOrPlural(
  count: number,
  singular: string,
  plural: string,
): string {
  return count === 1 ? singular : plural;
}
