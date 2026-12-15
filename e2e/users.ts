import path from "node:path";

export const AUTH_DIR = path.join(__dirname, ".auth");
export const stateOf = (key: keyof typeof USERS) => path.join(AUTH_DIR, `${key}.json`);

export const USERS = {
  manager: { id: "e2e_manager", name: "Test Manager", role: "MANAGER", specializations: [] },
  sound: { id: "e2e_sound", name: "Test Sound Tech", role: "WORKER", specializations: ["SOUND_ENGINEERING"] },
  light: { id: "e2e_light", name: "Test Lighting Tech", role: "WORKER", specializations: ["LIGHTING_ENGINEERING"] },
  stage: { id: "e2e_stage", name: "Test Stage Hand", role: "WORKER", specializations: ["STAGE_SETUP"] },
} as const;
