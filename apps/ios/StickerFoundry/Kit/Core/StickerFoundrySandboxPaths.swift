import Darwin
import Foundation

/// Strict `realpath`-canonicalized sandbox jail for `/_capacitor_file_<abs_path>` requests.
///
/// Only files inside `<NSTemporaryDirectory()>/StickerFoundryPickedMedia/` or
/// `<Application Support>/StickerFoundryData/` may be served to the WebView. Symlink escapes,
/// sibling prefix collisions, `..` segments, and null bytes are rejected.
public final class StickerFoundrySandboxPaths: @unchecked Sendable {
  public static let pickedMediaFolderName = "StickerFoundryPickedMedia"
  public static let dataFolderName = "StickerFoundryData"

  public let pickedMediaRoot: URL
  public let dataRoot: URL
  private let canonicalPickedMediaPrefix: String
  private let canonicalDataPrefix: String

  public static func defaultPickedMediaRoot() -> URL {
    URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
      .appendingPathComponent(pickedMediaFolderName, isDirectory: true)
  }

  public static func defaultDataRoot() throws -> URL {
    let support = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    return support.appendingPathComponent(dataFolderName, isDirectory: true)
  }

  public init(pickedMediaRoot: URL? = nil, dataRoot: URL? = nil) throws {
    let pRoot = pickedMediaRoot ?? Self.defaultPickedMediaRoot()
    let dRoot = try dataRoot ?? Self.defaultDataRoot()
    let fm = FileManager.default
    try fm.createDirectory(at: pRoot, withIntermediateDirectories: true)
    try fm.createDirectory(at: dRoot, withIntermediateDirectories: true)

    let canonPicked = Self.canonicalizePath(pRoot)
    let canonData = Self.canonicalizePath(dRoot)
    self.pickedMediaRoot = URL(fileURLWithPath: canonPicked, isDirectory: true)
    self.dataRoot = URL(fileURLWithPath: canonData, isDirectory: true)
    self.canonicalPickedMediaPrefix = Self.withTrailingSlash(canonPicked)
    self.canonicalDataPrefix = Self.withTrailingSlash(canonData)
  }

  public static func canonicalizePath(_ url: URL) -> String {
    let fm = FileManager.default
    var probe = url.standardizedFileURL
    var tail: [String] = []
    while !fm.fileExists(atPath: probe.path) {
      let last = probe.lastPathComponent
      let parent = probe.deletingLastPathComponent()
      if parent.path == probe.path { break }
      tail.append(last)
      probe = parent
    }

    let resolvedBase: String =
      probe.path.withCString { cPath -> String? in
        guard let ptr = Darwin.realpath(cPath, nil) else { return nil }
        defer { Darwin.free(ptr) }
        return String(cString: ptr)
      } ?? probe.resolvingSymlinksInPath().standardizedFileURL.path

    var resolvedURL = URL(fileURLWithPath: resolvedBase)
    for component in tail.reversed() {
      resolvedURL.appendPathComponent(component)
    }
    var path = resolvedURL.standardizedFileURL.path
    while path.count > 1, path.hasSuffix("/") { path.removeLast() }
    return path
  }

  private static func withTrailingSlash(_ path: String) -> String {
    path.hasSuffix("/") ? path : path + "/"
  }

  public func canonicalAllowedFilePath(_ rawPath: String) -> String? {
    guard rawPath.hasPrefix("/"),
      !rawPath.contains("\0"),
      !rawPath.contains("\\"),
      !rawPath.split(separator: "/").contains("..")
    else {
      return nil
    }
    let canonical = Self.canonicalizePath(URL(fileURLWithPath: rawPath))
    guard
      canonical.hasPrefix(canonicalPickedMediaPrefix)
        || canonical.hasPrefix(canonicalDataPrefix)
    else {
      return nil
    }
    return canonical
  }

  public func isAllowedServedPath(_ rawPath: String) -> Bool {
    canonicalAllowedFilePath(rawPath) != nil
  }

  public func makePickedMediaFileURL(ext: String = "jpg") throws -> URL {
    try FileManager.default.createDirectory(at: pickedMediaRoot, withIntermediateDirectories: true)
    let cleanExt = ext.trimmingCharacters(in: CharacterSet(charactersIn: ". ")).lowercased()
    let fileExt = cleanExt.isEmpty ? "jpg" : cleanExt
    return pickedMediaRoot.appendingPathComponent("\(UUID().uuidString.lowercased()).\(fileExt)")
  }
}
