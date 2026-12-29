import { ensureAssets } from "@/init/assets";

const options: { dashboard?: boolean; archiveDirectory?: string } = {};
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--") continue;
  if (arg === "--dashboard") {
    options.dashboard = true;
    continue;
  }
  if (arg === "--archive-dir") {
    const directory = args[index + 1];
    if (!directory || directory.startsWith("--")) throw new Error("--archive-dir needs a directory path");
    options.archiveDirectory = directory;
    index += 1;
    continue;
  }
  throw new Error(`Unknown asset setup option ${arg}`);
}

await ensureAssets("setup", process.cwd(), options);
console.log(
  options.dashboard
    ? "Persona artwork, voice clips, fonts and dashboard videos verified."
    : "Persona artwork, voice clips and fonts verified.",
);
