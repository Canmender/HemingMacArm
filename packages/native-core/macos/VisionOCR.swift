// macOS Apple Vision OCR CLI：由 Rust heming-native 在构建时编译并内嵌。
// 协议：stdin 每行一个图片路径；stdout 每行 `base64(路径)\tbase64(识别文本)`。
// 只输出识别到文字的条目，路径原样回传以便 Rust 侧按路径建索引。

import Foundation
import Vision

let maxChars: Int = {
    guard CommandLine.arguments.count > 1 else { return 800 }
    return Int(CommandLine.arguments[1]) ?? 800
}()

let inputData = FileHandle.standardInput.readDataToEndOfFile()
let inputText = String(data: inputData, encoding: .utf8) ?? ""
let paths = inputText
    .split(separator: "\n", omittingEmptySubsequences: true)
    .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
    .filter { !$0.isEmpty }

func encoded(_ value: String) -> String {
    Data(value.utf8).base64EncodedString()
}

// 每张图独立创建一个 request，并发交给 Vision/ANE；按输入顺序输出，结果 deterministic。
var recognized: [String?] = [String?](repeating: nil, count: paths.count)
let resultLock = NSLock()

DispatchQueue.concurrentPerform(iterations: paths.count) { index in
    let path = paths[index]
    guard FileManager.default.fileExists(atPath: path) else { return }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    // macOS 14 支持简体中文 + 英文；不支持的语言由 Vision 自行忽略。
    request.recognitionLanguages = ["zh-Hans", "en-US"]

    let handler = VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:])
    do {
        try handler.perform([request])
        let observations = (request.results as? [VNRecognizedTextObservation]) ?? []
        let lines = observations.compactMap { observation -> String? in
            let candidate = observation.topCandidates(1).first?.string ?? ""
            let singleLine = candidate
                .split(whereSeparator: \.isNewline)
                .joined(separator: " ")
                .trimmingCharacters(in: .whitespaces)
            return singleLine.isEmpty ? nil : singleLine
        }
        let text = lines.joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty {
            let truncated = String(text.prefix(max(maxChars, 64)))
            resultLock.lock()
            recognized[index] = truncated
            resultLock.unlock()
        }
    } catch {
        // 单张图解码失败不影响其它图片，和 Windows 端一样静默跳过。
    }
}

for index in 0..<paths.count {
    guard let text = recognized[index] else { continue }
    print("\(encoded(paths[index]))\t\(encoded(text))")
}


