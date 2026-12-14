export const db = {
  async findOne(table: string, id: string) {
    return { id, table };
  },
  async remove(table: string, id: string) {
    return true;
  },
};
