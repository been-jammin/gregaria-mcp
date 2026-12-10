import { test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { athleteIdArg } from "./shared.js"
test("athlete_id accepts bare and i-prefixed ids", () => {
  const s = z.object(athleteIdArg)
  for (const id of ["12207106", "i783747"]) assert.equal(s.parse({ athlete_id: id }).athlete_id, id)
  for (const id of ["x12", "i", "ii12", "12a"]) assert.throws(() => s.parse({ athlete_id: id }))
})
