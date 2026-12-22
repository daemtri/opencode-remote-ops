// Download, verify, extract and install a managed database client for the
// Psychoscript GUI runtime.

const clients = require("./clients.js");

function psQuote(text) {
  return "'" + String(text).replace(/'/g, "''") + "'";
}

function parseSha256(text) {
  const match = /\b([0-9a-fA-F]{64})\b/.exec(String(text || ""));
  return match ? match[1].toLowerCase() : "";
}

async function runHashSpec(Process, spec) {
  try {
    const out = await Process.RunAsync(spec);
    if (!out || out.ok !== true || out.code !== 0) return "";
    return parseSha256(String(out.stdout || "") + "\n" + String(out.stderr || ""));
  } catch (e) {
    return "";
  }
}

async function hashFileWithSystem(Process, platform, filePath) {
  if (!Process || typeof Process.RunAsync !== "function") return "";
  if (platform === "windows") {
    let hash = await runHashSpec(Process, {
      program: "certutil.exe",
      args: ["-hashfile", filePath, "SHA256"],
      timeout: 30,
    });
    if (hash) return hash;
    const command = "(Get-FileHash -Algorithm SHA256 -LiteralPath " + psQuote(filePath) + ").Hash";
    hash = await runHashSpec(Process, {
      program: "powershell.exe",
      args: ["-NoProfile", "-Command", command],
      timeout: 30,
    });
    return hash;
  }
  if (platform === "macos" || platform === "darwin") {
    return runHashSpec(Process, {
      program: "shasum",
      args: ["-a", "256", filePath],
      timeout: 30,
    });
  }
  return runHashSpec(Process, { program: "sha256sum", args: [filePath], timeout: 30 });
}

function joinPath(base, name) {
  const a = String(base || "").replace(/[\\/]+$/, "");
  const b = String(name || "").replace(/^[\\/]+/, "");
  return a ? a + "/" + b : b;
}

function errorText(error) {
  if (error && typeof error.message === "string") return error.message;
  return String(error === undefined || error === null ? "未知错误" : error);
}

async function installClientPackage(input) {
  const opts = input && typeof input === "object" ? input : {};
  const manifest = opts.manifest;
  const platform = opts.platform || "";
  const Http = opts.Http;
  const App = opts.App;
  const Process = opts.Process;
  const onPhase = typeof opts.onPhase === "function" ? opts.onPhase : () => {};

  if (!manifest || !manifest.url || !Array.isArray(manifest.files)) {
    return { ok: false, error: "客户端安装配置无效" };
  }
  if (!Http || typeof Http.FetchAsync !== "function") {
    return { ok: false, error: "缺少网络权限（network），无法下载客户端安装包" };
  }
  if (!App || !Process) {
    return { ok: false, error: "客户端安装服务不可用" };
  }

  const tempArchiveRel = clients.TEMP_ARCHIVE_REL;
  const tempExtractRel = clients.TEMP_EXTRACT_REL;
  const keepRel = tempExtractRel + "/.keep";
  const archivePath = joinPath(App.TempDir(), tempArchiveRel);
  const extractDir = joinPath(App.TempDir(), tempExtractRel);
  const cleanupRels = [tempArchiveRel, keepRel].concat(
    manifest.files.map((file) => tempExtractRel + "/" + file.archivePath)
  );
  const writtenFinal = [];
  const hashFile =
    typeof opts.hashFile === "function"
      ? opts.hashFile
      : (filePath) => hashFileWithSystem(Process, platform, filePath);

  function phase(name) {
    try {
      onPhase(name);
    } catch (e) {
      // Progress reporting must not break the install.
    }
  }

  async function rollbackFinal() {
    for (const rel of writtenFinal) {
      try {
        await App.DeleteDataFileAsync(rel);
      } catch (e) {
        // best-effort rollback
      }
    }
  }

  async function cleanupTemp() {
    for (const rel of cleanupRels) {
      try {
        await App.DeleteDataFileAsync(rel, { temp: true });
      } catch (e) {
        // best-effort scratch cleanup
      }
    }
  }

  try {
    phase("downloading");
    let res;
    try {
      res = await Http.FetchAsync({ url: manifest.url, responseType: "bytes", timeout: 120 });
    } catch (e) {
      return { ok: false, error: "下载客户端失败：" + errorText(e) };
    }
    if (!res || res.ok !== true) {
      const status = res && res.status ? "HTTP " + res.status : "";
      const detail = res && res.error ? String(res.error) : status || "无响应";
      return { ok: false, error: "下载客户端失败：" + detail };
    }
    const bytes = res.bytes;
    if (!bytes || typeof bytes.length !== "number" || bytes.length === 0) {
      return { ok: false, error: "下载客户端失败：响应为空" };
    }

    phase("verifying");
    let writeResult = await App.WriteDataFileAsync(tempArchiveRel, bytes, {
      temp: true,
      createDirs: true,
    });
    if (!writeResult || writeResult.ok === false) {
      return {
        ok: false,
        error: "写入临时安装包失败：" + ((writeResult && writeResult.error) || "未知错误"),
      };
    }
    let actual = "";
    try {
      actual = String(await hashFile(archivePath)).toLowerCase();
    } catch (e) {
      return { ok: false, error: "客户端安装包校验失败：" + errorText(e) };
    }
    if (!actual) {
      return { ok: false, error: "客户端安装包校验失败（无法计算 SHA-256）" };
    }
    if (actual !== String(manifest.sha256 || "").toLowerCase()) {
      return { ok: false, error: "客户端安装包校验失败（SHA-256 不匹配）" };
    }

    writeResult = await App.WriteDataFileAsync(keepRel, "", { temp: true, createDirs: true });
    if (!writeResult || writeResult.ok === false) {
      return {
        ok: false,
        error: "创建临时解压目录失败：" + ((writeResult && writeResult.error) || "未知错误"),
      };
    }
    try {
      await App.DeleteDataFileAsync(keepRel, { temp: true });
    } catch (e) {
      // ignore
    }

    phase("extracting");
    let tarOut;
    try {
      tarOut = await Process.RunAsync({
        program: platform === "windows" ? "tar.exe" : "tar",
        args: ["-xf", archivePath, "-C", extractDir],
        timeout: 60,
      });
    } catch (e) {
      tarOut = { ok: false, error: errorText(e) };
    }
    const tarOk = tarOut && tarOut.ok === true && tarOut.code === 0;
    if (!tarOk) {
      if (platform === "windows") {
        let psOut;
        try {
          psOut = await Process.RunAsync({
            program: "powershell.exe",
            args: [
              "-NoProfile",
              "-Command",
              "Expand-Archive -LiteralPath " +
                psQuote(archivePath) +
                " -DestinationPath " +
                psQuote(extractDir) +
                " -Force",
            ],
            timeout: 60,
          });
        } catch (e) {
          psOut = { ok: false, error: errorText(e) };
        }
        if (!psOut || psOut.ok !== true || psOut.code !== 0) {
          const detail = [
            tarOut && (tarOut.error || tarOut.stderr),
            psOut && (psOut.error || psOut.stderr),
          ]
            .filter(Boolean)
            .join("; ")
            .trim();
          return {
            ok: false,
            error: "解压客户端安装包失败" + (detail ? "：" + String(detail).slice(0, 200) : ""),
          };
        }
      } else {
        const detail = String((tarOut && (tarOut.error || tarOut.stderr || tarOut.stdout)) || "").trim();
        return {
          ok: false,
          error: "解压客户端安装包失败" + (detail ? "：" + detail.slice(0, 200) : ""),
        };
      }
    }

    phase("installing");
    for (const file of manifest.files) {
      const extractedRel = tempExtractRel + "/" + file.archivePath;
      let content;
      if (file.text) {
        content = await App.ReadDataFileAsync(extractedRel, { temp: true });
      } else {
        if (typeof App.ReadDataBytesAsync !== "function") {
          await rollbackFinal();
          return { ok: false, error: "客户端安装服务不支持二进制文件读取" };
        }
        content = await App.ReadDataBytesAsync(extractedRel, { temp: true });
      }
      if (content === null || content === undefined) {
        await rollbackFinal();
        return { ok: false, error: "客户端安装包内容不完整：" + file.archivePath };
      }
      const destRel = manifest.installRoot + "/" + file.dest;
      const written = await App.WriteDataFileAsync(destRel, content, { createDirs: true });
      if (!written || written.ok === false) {
        await rollbackFinal();
        return {
          ok: false,
          error: "写入客户端文件失败（" + file.dest + "）：" + ((written && written.error) || "未知错误"),
        };
      }
      writtenFinal.push(destRel);
    }
    return { ok: true };
  } catch (e) {
    await rollbackFinal();
    return { ok: false, error: "安装客户端失败：" + errorText(e) };
  } finally {
    await cleanupTemp();
  }
}

module.exports = { installClientPackage, psQuote, hashFileWithSystem };
