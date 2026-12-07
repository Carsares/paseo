import { constants, copyFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function downloadsDirectory() {
  return path.join(homedir(), "Downloads");
}

export function copyWithoutOverwrite(source, directory, filename = path.basename(source)) {
  const extension = filename.match(/\.tar\.(?:gz|xz|bz2)$/i)?.[0] ?? path.extname(filename);
  const stem = path.basename(filename, extension);
  mkdirSync(directory, { recursive: true });

  for (let number = 1; ; number += 1) {
    const name = number === 1 ? filename : `${stem}-${number}${extension}`;
    const destination = path.join(directory, name);
    try {
      copyFileSync(source, destination, constants.COPYFILE_EXCL);
      return destination;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}
