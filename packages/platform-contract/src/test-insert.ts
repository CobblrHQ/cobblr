/** A unit fixture's INSERT ... RETURNING answers both Kysely single-row doors. */
export function returningTestInsert<Row>(write: (value: Record<string, unknown>) => void, row: () => Row) {
  return {
    values: (value: Record<string, unknown>) => {
      write(value);
      return {
        returning: (_columns: readonly string[]) => ({
          executeTakeFirst: async (): Promise<Row | undefined> => row(),
          executeTakeFirstOrThrow: async (): Promise<Row> => row(),
        }),
      };
    },
  };
}
