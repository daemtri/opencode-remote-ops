// Per-platform managed database client manifests and path helpers (pure logic).

const TEMP_ARCHIVE_REL = "client-install/mysql.nupkg";
const TEMP_EXTRACT_REL = "client-install/extract";

const MYSQL_MANIFEST = {
  tool: "mysql",
  version: "8.0.26",
  platform: "windows",
  url: "https://community.chocolatey.org/api/v2/package/mysql-cli/8.0.26",
  sha256: "2f9b0af7e7e60e5c2c3ad6ca920692b42a92cfadd9a26140a1fcb9ab3c95f077",
  archiveBytes: 3312437,
  license: "GPLv2",
  sourceLabel: "Chocolatey mysql-cli 8.0.26（Oracle MySQL Community Edition 客户端）",
  installRoot: "clients/mysql/8.0.26",
  program: "mysql.exe",
  files: [
    { archivePath: "tools/mysql.exe", dest: "mysql.exe" },
    { archivePath: "tools/libcrypto-1_1-x64.dll", dest: "libcrypto-1_1-x64.dll" },
    { archivePath: "tools/libssl-1_1-x64.dll", dest: "libssl-1_1-x64.dll" },
    { archivePath: "tools/LICENSE.txt", dest: "LICENSE.txt", text: true },
  ],
};

function getManifest(tool) {
  return tool === "mysql" ? MYSQL_MANIFEST : null;
}

function supportsInstall(tool, platform) {
  return tool === "mysql" && platform === "windows";
}

function trimDir(dataDir) {
  return String(dataDir === undefined || dataDir === null ? "" : dataDir).replace(/[\\/]+$/, "");
}

function managedProgramPath(dataDir, tool, platform) {
  if (!supportsInstall(tool, platform)) return "";
  const base = trimDir(dataDir);
  const rel = MYSQL_MANIFEST.installRoot + "/" + MYSQL_MANIFEST.program;
  return base ? base + "/" + rel : rel;
}

function managedLicenseRel(tool) {
  if (tool !== "mysql") return "";
  return MYSQL_MANIFEST.installRoot + "/LICENSE.txt";
}

function managedFileRels(tool) {
  if (tool !== "mysql") return [];
  return MYSQL_MANIFEST.files.map((file) => MYSQL_MANIFEST.installRoot + "/" + file.dest);
}

module.exports = {
  MYSQL_MANIFEST,
  TEMP_ARCHIVE_REL,
  TEMP_EXTRACT_REL,
  getManifest,
  supportsInstall,
  managedProgramPath,
  managedLicenseRel,
  managedFileRels,
};
