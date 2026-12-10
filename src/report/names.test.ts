import { expect, test } from "bun:test";
import { isDeletedAccount } from "./names";

test("deleted accounts are recognised by Discord's placeholder username", () => {
  expect(isDeletedAccount({ username: "deleted_user_3a9f0c21b7e4", global_name: null })).toBe(true);
  expect(isDeletedAccount({ username: "deleted_user_fan", global_name: null })).toBe(false);
  expect(isDeletedAccount({ username: "deleted_user_3a9f0c21b7e4", global_name: "Lili" })).toBe(false);
  expect(isDeletedAccount({ username: "lalisa", global_name: null })).toBe(false);
});
