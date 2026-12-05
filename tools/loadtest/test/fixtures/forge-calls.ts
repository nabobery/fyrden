import { createRepo, deleteRepo, openPull } from "../../git/lib/forge.ts";

const target = {
  origin: process.env.FORGE_TEST_ORIGIN as string,
  token: "fyd_synthetic_forge",
};
const fullName = await createRepo(target, "direct");
await openPull(target, fullName, "topic", "main");
console.log(await deleteRepo(target, fullName));
