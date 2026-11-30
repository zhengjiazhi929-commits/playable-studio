import Foundation
import NaturalLanguage

// Encode batches on standard input; never send project text to a remote service.
guard let encoder = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese) else {
    FileHandle.standardError.write(Data("Chinese sentence embedding unavailable".utf8))
    exit(2)
}
do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    let texts = try JSONDecoder().decode([String].self, from: input)
    let vectors = texts.map { encoder.vector(for: $0) ?? [] }
    let output = try JSONEncoder().encode(vectors)
    FileHandle.standardOutput.write(output)
} catch { exit(3) }
