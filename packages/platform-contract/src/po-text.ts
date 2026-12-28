/** PURE. A customer's order number as a line says it: "PO 7781", and "PO-7781"
 *  as it stands when the number already starts with PO, never "PO PO-7781". */
export const poText = (number: string): string => (/^p\.?\s?o(?![a-z])/i.test(number.trim()) ? number.trim() : `PO ${number.trim()}`);
