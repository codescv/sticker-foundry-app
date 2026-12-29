import Compression
import Foundation

/// Validation errors surfaced by `ZipExportValidator` (mirroring Android
/// `ZipExportValidator.java`).
public enum ZipExportValidationError: Error, LocalizedError, Equatable, Sendable {
  case invalidURL(String)
  case invalidZip(String)
  case ioError(String)

  public var errorDescription: String? {
    switch self {
    case .invalidURL(let msg), .invalidZip(let msg), .ioError(let msg):
      return msg
    }
  }
}

/// Summary of a validated exported sticker-pack ZIP archive.
public struct ZipExportValidationResult: Equatable, Sendable {
  public let entryCount: Int
  public let uncompressedBytes: Int64
  public let fileSizeBytes: Int64

  public init(entryCount: Int, uncompressedBytes: Int64, fileSizeBytes: Int64) {
    self.entryCount = entryCount
    self.uncompressedBytes = uncompressedBytes
    self.fileSizeBytes = fileSizeBytes
  }
}

/// Hardened validator for exported sticker-pack ZIP downloads prior to sharing or saving to Files.
///
/// Mirrors Android's `ZipExportValidator.java` 1:1:
/// - HTTPS-only download URL validation (no userinfo, no control chars; optional loopback HTTP
///   strictly for unit tests) and HTTPS-preserving redirect resolution.
/// - Strict `.zip` filename sanitization (`<= 80` chars, safe ASCII basename).
/// - ZIP local header magic (`PK\x03\x04`) check.
/// - Central Directory inspection (with ZIP64 support) rejecting encrypted entries (`0x0041`),
///   Unix/macOS/DOS symlink mode (`S_IFLNK = 0o120000`), malformed paths, and `> 2000` entries.
/// - Streaming decompression audit (constant 32 KiB scratch buffer; never buffers full entries into
///   RAM) enforcing `<= 2000` entries, `<= 250 MiB` total uncompressed bytes, and strict entry path
///   safety (rejecting `..`, `.`, leading `/`, `\`, NUL/control chars, empty segments, and Windows
///   drive prefixes).
public enum ZipExportValidator {
  public static let maxZipFileBytes: Int64 = 100 * 1024 * 1024
  public static let maxUncompressedBytes: Int64 = 250 * 1024 * 1024
  public static let maxEntries = 2000
  public static let maxRedirects = 3
  public static let maxFileNameLength = 80
  private static let maxCentralDirBytes = 16 * 1024 * 1024
  private static let defaultFileName = "sticker-foundry-export.zip"

  private struct CentralEntry {
    let rawPath: String
    let gpFlags: UInt16
    let compressionMethod: UInt16
    let crc32: UInt32
    let compressedSize: UInt64
    let uncompressedSize: UInt64
    let localHeaderOffset: UInt64
    let externalAttrs: UInt32
    let versionMadeBy: UInt16
  }

  private static let crc32Table: [UInt32] = (0..<256).map { i in
    var c = UInt32(i)
    for _ in 0..<8 {
      c = (c & 1) != 0 ? (0xEDB8_8320 ^ (c >> 1)) : (c >> 1)
    }
    return c
  }

  /// Computes standard IEEE 802.3 CRC-32 for ZIP entry verification.
  public static func crc32(_ data: Data) -> UInt32 {
    data.withUnsafeBytes { raw in
      let buf = raw.bindMemory(to: UInt8.self)
      return crc32Update(0xFFFF_FFFF, base: buf.baseAddress, count: buf.count) ^ 0xFFFF_FFFF
    }
  }

  private static func crc32Update(
    _ state: UInt32, base: UnsafePointer<UInt8>?, count: Int
  ) -> UInt32 {
    guard let base, count > 0 else { return state }
    var c = state
    for i in 0..<count {
      c = crc32Table[Int((c ^ UInt32(base[i])) & 0xFF)] ^ (c >> 8)
    }
    return c
  }

  public static func validateExportURL(
    _ rawURL: String?, allowLoopbackHttpForTests: Bool = false
  ) throws -> URL {
    guard let rawURL,
      !rawURL.isEmpty,
      rawURL == rawURL.trimmingCharacters(in: .whitespacesAndNewlines),
      !containsControlOrNul(rawURL),
      let components = URLComponents(string: rawURL),
      let url = components.url
    else {
      throw ZipExportValidationError.invalidURL("Missing or invalid export download URL")
    }
    let scheme = (components.scheme ?? "").lowercased()
    let host = (components.host ?? "").lowercased()
    guard !host.isEmpty else {
      throw ZipExportValidationError.invalidURL("Export download URL missing host")
    }
    guard components.user == nil, components.password == nil,
      components.percentEncodedUser == nil, components.percentEncodedPassword == nil
    else {
      throw ZipExportValidationError.invalidURL("Refusing export download URL with userinfo")
    }
    if scheme == "https" {
      return url
    }
    if allowLoopbackHttpForTests && scheme == "http" && (host == "127.0.0.1" || host == "localhost")
    {
      return url
    }
    throw ZipExportValidationError.invalidURL(
      "Refusing non-HTTPS export download URL scheme: \(scheme)")
  }

  public static func resolveRedirectURL(
    currentURL: URL, rawLocation: String?, allowLoopbackHttpForTests: Bool = false
  ) throws -> URL {
    guard let rawLocation,
      !rawLocation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      !containsControlOrNul(rawLocation)
    else {
      throw ZipExportValidationError.invalidURL("Invalid export redirect Location header")
    }
    let trimmed = rawLocation.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let resolved = URL(string: trimmed, relativeTo: currentURL)?.absoluteURL else {
      throw ZipExportValidationError.invalidURL("Malformed export redirect Location")
    }
    if currentURL.scheme?.lowercased() == "https", resolved.scheme?.lowercased() != "https" {
      throw ZipExportValidationError.invalidURL("Refusing HTTPS -> HTTP export redirect downgrade")
    }
    return try validateExportURL(
      resolved.absoluteString, allowLoopbackHttpForTests: allowLoopbackHttpForTests)
  }

  public static func sanitizeZipFileName(_ rawName: String?) -> String {
    var name = (rawName ?? "").replacingOccurrences(of: "\0", with: "_")
    if let last = name.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last {
      name = String(last)
    }
    name = name.replacingOccurrences(of: "..", with: "_")
    let allowed = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
    name = String(name.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" })
    let trimSet = CharacterSet(charactersIn: "._-")
    name = trimLeading(name, in: trimSet)

    if name.lowercased().hasSuffix(".zip") {
      name = String(name.dropLast(4))
    }
    name = trimTrailing(name, in: trimSet)
    if name.isEmpty { return defaultFileName }

    let maxStem = maxFileNameLength - 4
    if name.count > maxStem {
      name = trimTrailing(String(name.prefix(maxStem)), in: trimSet)
    }
    return name.isEmpty ? defaultFileName : "\(name).zip"
  }

  public static func validateZipFile(
    _ zipURL: URL,
    maxEntries: Int = ZipExportValidator.maxEntries,
    maxUncompressedBytes: Int64 = ZipExportValidator.maxUncompressedBytes,
    maxFileBytes: Int64 = ZipExportValidator.maxZipFileBytes
  ) throws -> ZipExportValidationResult {
    let fm = FileManager.default
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: zipURL.path, isDirectory: &isDir), !isDir.boolValue else {
      throw ZipExportValidationError.ioError("Export ZIP file does not exist")
    }
    let attrs = try fm.attributesOfItem(atPath: zipURL.path)
    let fileLen = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    if fileLen < 22 {
      throw ZipExportValidationError.ioError("Export ZIP archive is truncated")
    }
    if fileLen > maxFileBytes {
      throw ZipExportValidationError.invalidZip("Export ZIP archive exceeds max file size")
    }

    let data: Data
    do {
      data = try Data(contentsOf: zipURL, options: .mappedIfSafe)
    } catch {
      throw ZipExportValidationError.ioError("Unable to read export ZIP file")
    }
    return try validateZipData(
      data, maxEntries: maxEntries, maxUncompressedBytes: maxUncompressedBytes,
      maxFileBytes: maxFileBytes)
  }

  public static func validateZipData(
    _ data: Data,
    maxEntries: Int = ZipExportValidator.maxEntries,
    maxUncompressedBytes: Int64 = ZipExportValidator.maxUncompressedBytes,
    maxFileBytes: Int64 = ZipExportValidator.maxZipFileBytes
  ) throws -> ZipExportValidationResult {
    let fileLen = Int64(data.count)
    if fileLen < 22 {
      throw ZipExportValidationError.ioError("Export ZIP archive is truncated")
    }
    if fileLen > maxFileBytes {
      throw ZipExportValidationError.invalidZip("Export ZIP archive exceeds max file size")
    }
    guard u32(data, 0) == 0x0403_4B50 else {
      throw ZipExportValidationError.ioError(
        "Export file does not start with ZIP magic (PK\\x03\\x04)")
    }

    let (entries, cdOffset) = try parseCentralDirectory(data, maxEntries: maxEntries)
    let sortedEntries = entries.sorted { $0.localHeaderOffset < $1.localHeaderOffset }
    var totalUncompressed: Int64 = 0
    var expectedOffset = 0

    for entry in sortedEntries {
      if (entry.gpFlags & 0x0041) != 0 {
        throw ZipExportValidationError.invalidZip(
          "Encrypted ZIP entries are forbidden: \(entry.rawPath)")
      }
      let hostOS = (entry.versionMadeBy >> 8) & 0xFF
      if hostOS == 0 || hostOS == 3 || hostOS == 19 {
        let mode = (entry.externalAttrs >> 16) & 0xF000
        if mode == 0xA000 {
          throw ZipExportValidationError.invalidZip(
            "Symlink entries are forbidden in export ZIP: \(entry.rawPath)")
        }
      }
      let isDir = entry.rawPath.hasSuffix("/")
      try validateEntryPath(entry.rawPath, isDirectory: isDir)

      guard let base = Int(exactly: entry.localHeaderOffset),
        base >= 0, base <= cdOffset - 30,
        u32(data, base) == 0x0403_4B50
      else {
        throw ZipExportValidationError.ioError("Corrupt local header for \(entry.rawPath)")
      }
      guard base == expectedOffset else {
        throw ZipExportValidationError.invalidZip(
          "Overlapping or unreferenced local ZIP header before \(entry.rawPath)")
      }
      let localFlags = u16(data, base + 6)
      if (localFlags & 0x0041) != 0 {
        throw ZipExportValidationError.invalidZip(
          "Encrypted ZIP entries are forbidden: \(entry.rawPath)")
      }
      guard (localFlags & 0x0008) == (entry.gpFlags & 0x0008) else {
        throw ZipExportValidationError.invalidZip(
          "Local and central ZIP data-descriptor flag mismatch: \(entry.rawPath)")
      }
      let localMethod = u16(data, base + 8)
      guard localMethod == entry.compressionMethod else {
        throw ZipExportValidationError.invalidZip(
          "Local and central ZIP compression method mismatch: \(entry.rawPath)")
      }
      let localNameLen = Int(u16(data, base + 26))
      let localExtraLen = Int(u16(data, base + 28))
      let payloadStart = base + 30 + localNameLen + localExtraLen
      guard payloadStart <= cdOffset else {
        throw ZipExportValidationError.ioError("Truncated local header for \(entry.rawPath)")
      }
      let localNameSlice = data[
        (data.startIndex + base + 30)..<(data.startIndex + base + 30 + localNameLen)]
      guard let localName = String(data: localNameSlice, encoding: .utf8) else {
        throw ZipExportValidationError.invalidZip("Non-UTF8 local ZIP entry name")
      }
      guard localName == entry.rawPath else {
        throw ZipExportValidationError.invalidZip(
          "Local and central ZIP entry name mismatch: \(entry.rawPath)")
      }
      try validateEntryPath(localName, isDirectory: localName.hasSuffix("/"))

      guard let csize = Int(exactly: entry.compressedSize),
        csize >= 0, payloadStart <= cdOffset - csize
      else {
        throw ZipExportValidationError.ioError("ZIP entry exceeds archive bounds: \(entry.rawPath)")
      }

      let afterPayload = payloadStart + csize
      let nextOffset: Int
      if (entry.gpFlags & 0x0008) != 0 {
        nextOffset = try consumeDataDescriptor(
          data, at: afterPayload, limit: cdOffset, entry: entry)
      } else {
        nextOffset = afterPayload
      }

      if isDir {
        guard entry.compressedSize == 0, entry.uncompressedSize == 0, entry.crc32 == 0 else {
          throw ZipExportValidationError.invalidZip(
            "Directory ZIP entry must have zero size: \(entry.rawPath)")
        }
        expectedOffset = nextOffset
        continue
      }

      let remainingBudget = maxUncompressedBytes - totalUncompressed
      let actualBytes: Int64
      let actualCrc: UInt32
      switch entry.compressionMethod {
      case 0:
        actualBytes = Int64(csize)
        guard actualBytes <= remainingBudget else {
          throw ZipExportValidationError.invalidZip(
            "Export ZIP exceeds uncompressed size cap (\(maxUncompressedBytes) bytes)")
        }
        guard UInt64(actualBytes) == entry.uncompressedSize else {
          throw ZipExportValidationError.ioError("Stored entry size mismatch: \(entry.rawPath)")
        }
        let slice = data[
          (data.startIndex + payloadStart)..<(data.startIndex + payloadStart + csize)]
        actualCrc = crc32(slice)
      case 8:
        let slice = data[
          (data.startIndex + payloadStart)..<(data.startIndex + payloadStart + csize)]
        let audited = try auditInflatedDeflateStream(slice, maxBytes: remainingBudget)
        actualBytes = audited.bytes
        actualCrc = audited.crc32
        guard UInt64(actualBytes) == entry.uncompressedSize else {
          throw ZipExportValidationError.invalidZip(
            "DEFLATE entry uncompressed size mismatch: \(entry.rawPath)")
        }
      default:
        throw ZipExportValidationError.ioError(
          "Unsupported ZIP compression method \(entry.compressionMethod) for \(entry.rawPath)")
      }

      guard actualCrc == entry.crc32 else {
        throw ZipExportValidationError.invalidZip("ZIP entry CRC-32 mismatch: \(entry.rawPath)")
      }

      let (nextTotal, overflow) = totalUncompressed.addingReportingOverflow(actualBytes)
      guard !overflow, nextTotal <= maxUncompressedBytes else {
        throw ZipExportValidationError.invalidZip(
          "Export ZIP exceeds uncompressed size cap (\(maxUncompressedBytes) bytes)")
      }
      totalUncompressed = nextTotal
      expectedOffset = nextOffset
    }

    guard expectedOffset == cdOffset else {
      throw ZipExportValidationError.invalidZip(
        "Unreferenced data between last ZIP entry and central directory")
    }

    if entries.isEmpty {
      throw ZipExportValidationError.ioError("Export ZIP archive contains no entries")
    }
    return ZipExportValidationResult(
      entryCount: entries.count, uncompressedBytes: totalUncompressed, fileSizeBytes: fileLen)
  }

  public static func validateEntryPath(_ rawName: String, isDirectory: Bool) throws {
    guard !rawName.isEmpty else {
      throw ZipExportValidationError.invalidZip("Empty ZIP entry name")
    }
    if rawName.contains("\0") || rawName.contains("\\") {
      throw ZipExportValidationError.invalidZip("Illegal character in ZIP entry: \(rawName)")
    }
    for scalar in rawName.unicodeScalars where scalar.value < 0x20 {
      throw ZipExportValidationError.invalidZip("Control character in ZIP entry")
    }
    if rawName.hasPrefix("/") {
      throw ZipExportValidationError.invalidZip("Absolute path in ZIP entry: \(rawName)")
    }
    let chars = Array(rawName)
    if chars.count >= 2 && chars[1] == ":" {
      throw ZipExportValidationError.invalidZip("Drive-qualified path in ZIP entry: \(rawName)")
    }
    let trimmed = isDirectory && rawName.hasSuffix("/") ? String(rawName.dropLast()) : rawName
    guard !trimmed.isEmpty else {
      throw ZipExportValidationError.invalidZip("Invalid empty path in ZIP entry: \(rawName)")
    }
    for part in trimmed.split(separator: "/", omittingEmptySubsequences: false) {
      if part.isEmpty || part == "." || part == ".." {
        throw ZipExportValidationError.invalidZip(
          "Path traversal or invalid segment in ZIP entry: \(rawName)")
      }
    }
  }

  private static func consumeDataDescriptor(
    _ data: Data, at offset: Int, limit: Int, entry: CentralEntry
  ) throws -> Int {
    let hasSig = offset <= limit - 4 && u32(data, offset) == 0x0807_4B50
    let body = hasSig ? offset + 4 : offset
    if body <= limit - 12,
      u32(data, body) == entry.crc32,
      UInt64(u32(data, body + 4)) == entry.compressedSize,
      UInt64(u32(data, body + 8)) == entry.uncompressedSize
    {
      return body + 12
    }
    if body <= limit - 20,
      u32(data, body) == entry.crc32,
      u64(data, body + 4) == entry.compressedSize,
      u64(data, body + 12) == entry.uncompressedSize
    {
      return body + 20
    }
    throw ZipExportValidationError.invalidZip(
      "Missing or mismatched ZIP data descriptor for \(entry.rawPath)")
  }

  /// Streams raw DEFLATE bytes into a reusable 32 KiB buffer without retaining decompressed data,
  /// returning exact uncompressed byte count and IEEE CRC-32, or throwing once `maxBytes` is
  /// exceeded.
  private static func auditInflatedDeflateStream(
    _ raw: Data, maxBytes: Int64
  ) throws -> (bytes: Int64, crc32: UInt32) {
    if maxBytes < 0 {
      throw ZipExportValidationError.invalidZip("Export ZIP exceeds uncompressed size cap")
    }
    let dummyDst = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
    let dummySrc = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
    defer {
      dummyDst.deallocate()
      dummySrc.deallocate()
    }
    var stream = compression_stream(
      dst_ptr: dummyDst, dst_size: 0, src_ptr: UnsafePointer(dummySrc), src_size: 0, state: nil)
    guard
      compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB)
        == COMPRESSION_STATUS_OK
    else {
      throw ZipExportValidationError.ioError("Failed to initialize DEFLATE decoder")
    }
    defer { compression_stream_destroy(&stream) }

    let chunkSize = 32 * 1024
    var dstBuf = [UInt8](repeating: 0, count: chunkSize)
    var producedTotal: Int64 = 0
    var crcState: UInt32 = 0xFFFF_FFFF
    var exceeded = false

    let status: compression_status = raw.withUnsafeBytes { rawBuf in
      let srcBase = rawBuf.bindMemory(to: UInt8.self).baseAddress ?? UnsafePointer(dummySrc)
      stream.src_ptr = srcBase
      stream.src_size = raw.count

      while true {
        let step: compression_status = dstBuf.withUnsafeMutableBytes { dstRaw in
          let dstBase = dstRaw.bindMemory(to: UInt8.self).baseAddress!
          stream.dst_ptr = dstBase
          stream.dst_size = chunkSize
          let res = compression_stream_process(&stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
          let produced = chunkSize - stream.dst_size
          if produced > 0 {
            let (next, overflow) = producedTotal.addingReportingOverflow(Int64(produced))
            if overflow || next > maxBytes {
              exceeded = true
              return COMPRESSION_STATUS_ERROR
            }
            producedTotal = next
            crcState = crc32Update(crcState, base: UnsafePointer(dstBase), count: produced)
          }
          return res
        }
        if step == COMPRESSION_STATUS_END { return COMPRESSION_STATUS_END }
        if step != COMPRESSION_STATUS_OK { return step }
        if stream.src_size == 0 && stream.dst_size == chunkSize {
          return COMPRESSION_STATUS_ERROR
        }
      }
    }

    if exceeded {
      throw ZipExportValidationError.invalidZip("Export ZIP exceeds uncompressed size cap")
    }
    guard status == COMPRESSION_STATUS_END else {
      throw ZipExportValidationError.ioError("Corrupt or truncated DEFLATE stream in export ZIP")
    }
    return (producedTotal, crcState ^ 0xFFFF_FFFF)
  }

  private static func parseCentralDirectory(
    _ data: Data, maxEntries: Int
  ) throws -> (entries: [CentralEntry], cdOffset: Int) {
    let minOffset = max(0, data.count - 65_557)
    var eocdOffset: Int?
    var pos = data.count - 22
    while pos >= minOffset {
      if u32(data, pos) == 0x0605_4B50 {
        let commentLen = Int(u16(data, pos + 20))
        if pos + 22 + commentLen == data.count {
          eocdOffset = pos
          break
        }
      }
      pos -= 1
    }
    guard let eocd = eocdOffset else {
      throw ZipExportValidationError.ioError(
        "Export ZIP missing end-of-central-directory record")
    }

    let diskNumber16 = u16(data, eocd + 4)
    let cdStartDisk16 = u16(data, eocd + 6)
    let entriesOnDisk16 = u16(data, eocd + 8)
    let totalEntries16 = u16(data, eocd + 10)
    var totalEntries = UInt64(totalEntries16)
    var cdSize = UInt64(u32(data, eocd + 12))
    var cdOffset = UInt64(u32(data, eocd + 16))
    var cdEndLimit = eocd

    let needsZip64 =
      diskNumber16 == 0xFFFF || cdStartDisk16 == 0xFFFF || entriesOnDisk16 == 0xFFFF
      || totalEntries16 == 0xFFFF || cdSize == 0xFFFF_FFFF || cdOffset == 0xFFFF_FFFF
    if needsZip64 {
      guard eocd >= 20, u32(data, eocd - 20) == 0x0706_4B50 else {
        throw ZipExportValidationError.ioError("Missing ZIP64 EOCD locator")
      }
      let locDisk = u32(data, eocd - 16)
      let totalDisks = u32(data, eocd - 4)
      guard locDisk == 0, totalDisks <= 1 else {
        throw ZipExportValidationError.invalidZip("Multi-disk ZIP64 archives are unsupported")
      }
      let z64Offset = u64(data, eocd - 12)
      guard let z64 = Int(exactly: z64Offset), z64 >= 0, z64 <= eocd - 20 - 56,
        u32(data, z64) == 0x0606_4B50
      else {
        throw ZipExportValidationError.ioError("Corrupt ZIP64 EOCD")
      }
      let z64Disk = u32(data, z64 + 16)
      let z64CdStartDisk = u32(data, z64 + 20)
      let z64EntriesOnDisk = u64(data, z64 + 24)
      totalEntries = u64(data, z64 + 32)
      guard z64Disk == 0, z64CdStartDisk == 0, z64EntriesOnDisk == totalEntries else {
        throw ZipExportValidationError.invalidZip("Inconsistent or multi-disk ZIP64 EOCD")
      }
      cdSize = u64(data, z64 + 40)
      cdOffset = u64(data, z64 + 48)
      cdEndLimit = z64
    } else {
      guard diskNumber16 == 0, cdStartDisk16 == 0, entriesOnDisk16 == totalEntries16 else {
        throw ZipExportValidationError.invalidZip("Multi-disk or inconsistent ZIP EOCD")
      }
    }

    guard totalEntries > 0 else {
      throw ZipExportValidationError.ioError("Export ZIP archive has no central directory entries")
    }
    guard maxEntries > 0, let entryCount = Int(exactly: totalEntries), entryCount <= maxEntries
    else {
      throw ZipExportValidationError.invalidZip(
        "Export ZIP exceeds max entry count (\(maxEntries))")
    }
    guard let start = Int(exactly: cdOffset), let size = Int(exactly: cdSize),
      start >= 0, size >= 0, size <= maxCentralDirBytes, start <= cdEndLimit - size
    else {
      throw ZipExportValidationError.ioError("Export ZIP central directory out of bounds")
    }

    let end = start + size
    var cursor = start
    var entries: [CentralEntry] = []
    entries.reserveCapacity(entryCount)

    for _ in 0..<entryCount {
      guard cursor <= end - 46, u32(data, cursor) == 0x0201_4B50 else {
        throw ZipExportValidationError.ioError("Corrupt export ZIP central directory entry")
      }
      let versionMadeBy = u16(data, cursor + 4)
      let gpFlags = u16(data, cursor + 8)
      let method = u16(data, cursor + 10)
      let entryCrc = u32(data, cursor + 16)
      var compSize = UInt64(u32(data, cursor + 20))
      var uncompSize = UInt64(u32(data, cursor + 24))
      let nameLen = Int(u16(data, cursor + 28))
      let extraLen = Int(u16(data, cursor + 30))
      let commentLen = Int(u16(data, cursor + 32))
      let externalAttrs = u32(data, cursor + 38)
      var localOffset = UInt64(u32(data, cursor + 42))

      let headerEnd = cursor + 46 + nameLen + extraLen + commentLen
      guard headerEnd <= end else {
        throw ZipExportValidationError.ioError("Truncated export ZIP central directory entry")
      }
      let nameSlice = data[
        (data.startIndex + cursor + 46)..<(data.startIndex + cursor + 46 + nameLen)]
      guard let name = String(data: nameSlice, encoding: .utf8) else {
        throw ZipExportValidationError.invalidZip("Non-UTF8 ZIP entry name")
      }

      if compSize == 0xFFFF_FFFF || uncompSize == 0xFFFF_FFFF || localOffset == 0xFFFF_FFFF {
        var extraPos = cursor + 46 + nameLen
        let extraEnd = extraPos + extraLen
        while extraPos <= extraEnd - 4 {
          let tag = u16(data, extraPos)
          let len = Int(u16(data, extraPos + 2))
          extraPos += 4
          guard extraPos + len <= extraEnd else { break }
          if tag == 0x0001 {
            var p = extraPos
            if uncompSize == 0xFFFF_FFFF && p + 8 <= extraPos + len {
              uncompSize = u64(data, p)
              p += 8
            }
            if compSize == 0xFFFF_FFFF && p + 8 <= extraPos + len {
              compSize = u64(data, p)
              p += 8
            }
            if localOffset == 0xFFFF_FFFF && p + 8 <= extraPos + len {
              localOffset = u64(data, p)
            }
            break
          }
          extraPos += len
        }
      }

      entries.append(
        CentralEntry(
          rawPath: name,
          gpFlags: gpFlags,
          compressionMethod: method,
          crc32: entryCrc,
          compressedSize: compSize,
          uncompressedSize: uncompSize,
          localHeaderOffset: localOffset,
          externalAttrs: externalAttrs,
          versionMadeBy: versionMadeBy
        ))
      cursor = headerEnd
    }
    guard cursor == end else {
      throw ZipExportValidationError.invalidZip("Trailing bytes in export ZIP central directory")
    }
    return (entries, start)
  }

  private static func containsControlOrNul(_ value: String) -> Bool {
    value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
  }

  private static func trimLeading(_ s: String, in set: CharacterSet) -> String {
    var scalars = s.unicodeScalars[...]
    while let first = scalars.first, set.contains(first) { scalars.removeFirst() }
    return String(scalars)
  }

  private static func trimTrailing(_ s: String, in set: CharacterSet) -> String {
    var scalars = s.unicodeScalars[...]
    while let last = scalars.last, set.contains(last) { scalars.removeLast() }
    return String(scalars)
  }

  private static func u16(_ d: Data, _ o: Int) -> UInt16 {
    UInt16(d[d.startIndex + o]) | (UInt16(d[d.startIndex + o + 1]) << 8)
  }

  private static func u32(_ d: Data, _ o: Int) -> UInt32 {
    UInt32(d[d.startIndex + o])
      | (UInt32(d[d.startIndex + o + 1]) << 8)
      | (UInt32(d[d.startIndex + o + 2]) << 16)
      | (UInt32(d[d.startIndex + o + 3]) << 24)
  }

  private static func u64(_ d: Data, _ o: Int) -> UInt64 {
    UInt64(u32(d, o)) | (UInt64(u32(d, o + 4)) << 32)
  }
}
