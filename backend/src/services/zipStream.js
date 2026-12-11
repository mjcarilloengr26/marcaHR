// A small ZIP writer that streams to an HTTP response, for the photo backups.
//
// Written here rather than pulling in a package: photos are JPEGs that are
// already compressed, so entries are simply stored (method 0) and the whole
// format comes down to three fixed headers and a CRC. Streaming matters
// because a year of selfies runs to hundreds of megabytes, and the server
// has 512 MB in all — entries are written as they are read, a batch at a
// time, and never held together.
//
// Limits of plain ZIP, which the backup route checks before starting: at most
// 65,535 files and 4 GB. The route asks for a shorter date range instead.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

const MAX_ENTRIES = 65_000;
const MAX_BYTES = 3.8 * 1024 ** 3;

// Usage: const zip = createZipStream(res); await zip.add(name, buffer); …; await zip.finish();
function createZipStream(out) {
  const central = [];
  let offset = 0;
  const { time, date } = dosDateTime(new Date());

  // Respects backpressure, so a slow connection does not pile the whole
  // archive up in memory.
  const write = (buf) =>
    new Promise((resolve, reject) => {
      if (out.destroyed) return reject(new Error("Download was cancelled"));
      offset += buf.length;
      if (out.write(buf)) resolve();
      else out.once("drain", resolve);
    });

  async function add(name, data) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // file names are UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const at = offset;
    await write(local);
    await write(nameBuf);
    await write(data);
    central.push({ nameBuf, crc, size: data.length, at });
  }

  async function finish() {
    const start = offset;
    for (const e of central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4); // made by
      h.writeUInt16LE(20, 6); // needed
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(0, 10);
      h.writeUInt16LE(time, 12);
      h.writeUInt16LE(date, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.size, 20);
      h.writeUInt32LE(e.size, 24);
      h.writeUInt16LE(e.nameBuf.length, 28);
      // extra, comment, disk, internal attrs, external attrs: all zero
      h.writeUInt32LE(e.at, 42);
      await write(h);
      await write(e.nameBuf);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    await write(end);
    await new Promise((resolve) => out.end(resolve));
  }

  return { add, finish, get count() { return central.length; } };
}

module.exports = { createZipStream, crc32, MAX_ENTRIES, MAX_BYTES };
