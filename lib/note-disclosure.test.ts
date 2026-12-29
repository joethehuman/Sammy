import { strict as assert } from "node:assert";
import test from "node:test";
import { noteDisclosure } from "./note-disclosure";

test("early transcription, recording on the server and release have different disclosures", () => {
  assert.match(noteDisclosure(), /By default/);
  assert.match(noteDisclosure({ allow_devices: true, stream_notes: true }), /even if you cancel/);
  assert.match(noteDisclosure({ allow_devices: true, stream_notes: false }), /only after you release/);
  assert.match(noteDisclosure({ allow_devices: false, stream_notes: true }), /unavailable/);
});
