import Foundation

#if canImport(FoundationModels)
import FoundationModels

@available(macOS 26.0, *)
private struct BridgeError: Error {
  let code: String
  let message: String
  let reason: String?

  init(_ code: String, _ message: String, reason: String? = nil) {
    self.code = code
    self.message = message
    self.reason = reason
  }
}

@available(macOS 26.0, *)
private func writeJsonLine(_ payload: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
     let text = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
  } else {
    FileHandle.standardOutput.write(Data("{\"ok\":false,\"error\":\"serialization_failed\"}\n".utf8))
  }
}

@available(macOS 26.0, *)
private func unavailableReasonString(_ reason: SystemLanguageModel.Availability.UnavailableReason) -> String {
  switch reason {
  case .deviceNotEligible:
    return "deviceNotEligible"
  case .appleIntelligenceNotEnabled:
    return "appleIntelligenceNotEnabled"
  case .modelNotReady:
    return "modelNotReady"
  @unknown default:
    return "unknown"
  }
}

@available(macOS 26.0, *)
private func extractNullable(_ schemaDict: [String: Any]) -> (inner: [String: Any], nullable: Bool) {
  if let anyOf = schemaDict["anyOf"] as? [[String: Any]] {
    let nonNull = anyOf.filter { ($0["type"] as? String) != "null" }
    let hasNull = nonNull.count < anyOf.count
    if hasNull, nonNull.count == 1 {
      var merged = nonNull[0]
      if merged["description"] == nil, let desc = schemaDict["description"] {
        merged["description"] = desc
      }
      return (merged, true)
    }
  }

  if let typeList = schemaDict["type"] as? [String] {
    let nonNull = typeList.filter { $0 != "null" }
    let hasNull = nonNull.count < typeList.count
    if hasNull, let primary = nonNull.first {
      var copy = schemaDict
      copy["type"] = primary
      return (copy, true)
    }
  }

  return (schemaDict, false)
}

@available(macOS 26.0, *)
private func buildDynamicSchema(
  from rawSchema: [String: Any],
  nodeName: String
) throws -> DynamicGenerationSchema {
  let (schema, _) = extractNullable(rawSchema)
  let description = schema["description"] as? String

  if let constVal = schema["const"] as? String {
    return DynamicGenerationSchema(type: String.self, guides: [.constant(constVal)])
  }

  if let enumValues = schema["enum"] as? [String], !enumValues.isEmpty {
    return DynamicGenerationSchema(name: nodeName, description: description, anyOf: enumValues)
  }

  if let anyOf = schema["anyOf"] as? [[String: Any]], !anyOf.isEmpty {
    let nonNull = anyOf.filter { ($0["type"] as? String) != "null" }
    if nonNull.count == 1 {
      return try buildDynamicSchema(from: nonNull[0], nodeName: nodeName)
    }
    var branches: [DynamicGenerationSchema] = []
    for (idx, branch) in nonNull.enumerated() {
      branches.append(try buildDynamicSchema(from: branch, nodeName: "\(nodeName)_alt\(idx)"))
    }
    #if compiler(>=6.3)
    if #available(macOS 26.4, *), nonNull.count < anyOf.count {
      branches.append(DynamicGenerationSchema.null)
    }
    #endif
    return DynamicGenerationSchema(name: nodeName, description: description, anyOf: branches)
  }

  let jsonType = (schema["type"] as? String) ?? (schema["properties"] != nil ? "object" : "string")

  switch jsonType {
  case "object":
    let propsDict = (schema["properties"] as? [String: Any]) ?? [:]
    let requiredSet = Set((schema["required"] as? [String]) ?? [])
    var dynamicProps: [DynamicGenerationSchema.Property] = []
    for key in propsDict.keys.sorted() {
      guard let propObj = propsDict[key] as? [String: Any] else { continue }
      let (innerProp, isNullable) = extractNullable(propObj)
      let isOptional = !requiredSet.contains(key) || isNullable
      let propDesc = (propObj["description"] as? String) ?? (innerProp["description"] as? String)
      #if compiler(>=6.3)
      if #available(macOS 26.4, *), isNullable {
        let baseSchema = try buildDynamicSchema(from: innerProp, nodeName: "\(nodeName)_\(key)")
        let propSchema = DynamicGenerationSchema(
          name: "\(nodeName)_\(key)_nullable",
          description: innerProp["description"] as? String,
          anyOf: [baseSchema, DynamicGenerationSchema.null]
        )
        dynamicProps.append(
          DynamicGenerationSchema.Property(
            name: key,
            description: propDesc,
            schema: propSchema,
            isOptional: false
          )
        )
      } else {
        let propSchema = try buildDynamicSchema(from: innerProp, nodeName: "\(nodeName)_\(key)")
        dynamicProps.append(
          DynamicGenerationSchema.Property(
            name: key,
            description: propDesc,
            schema: propSchema,
            isOptional: isOptional
          )
        )
      }
      #else
      let propSchema = try buildDynamicSchema(from: innerProp, nodeName: "\(nodeName)_\(key)")
      dynamicProps.append(
        DynamicGenerationSchema.Property(
          name: key,
          description: propDesc,
          schema: propSchema,
          isOptional: isOptional
        )
      )
      #endif
    }
    #if compiler(>=6.3)
    if #available(macOS 26.4, *) {
      return DynamicGenerationSchema(
        name: nodeName,
        description: description,
        representNilExplicitlyInGeneratedContent: true,
        properties: dynamicProps
      )
    }
    #endif
    return DynamicGenerationSchema(
      name: nodeName,
      description: description,
      properties: dynamicProps
    )

  case "array":
    let itemDict = (schema["items"] as? [String: Any]) ?? ["type": "string"]
    let itemSchema = try buildDynamicSchema(from: itemDict, nodeName: "\(nodeName)_item")
    let minItems = schema["minItems"] as? Int
    let maxItems = schema["maxItems"] as? Int
    return DynamicGenerationSchema(
      arrayOf: itemSchema,
      minimumElements: minItems,
      maximumElements: maxItems
    )

  case "integer":
    var guides: [GenerationGuide<Int>] = []
    if let minVal = schema["minimum"] as? Int {
      guides.append(.minimum(minVal))
    }
    if let maxVal = schema["maximum"] as? Int {
      guides.append(.maximum(maxVal))
    }
    return DynamicGenerationSchema(type: Int.self, guides: guides)

  case "number":
    var guides: [GenerationGuide<Double>] = []
    if let minVal = (schema["minimum"] as? NSNumber)?.doubleValue {
      guides.append(.minimum(minVal))
    }
    if let maxVal = (schema["maximum"] as? NSNumber)?.doubleValue {
      guides.append(.maximum(maxVal))
    }
    return DynamicGenerationSchema(type: Double.self, guides: guides)

  case "boolean":
    return DynamicGenerationSchema(type: Bool.self)

  case "string":
    return DynamicGenerationSchema(type: String.self)

  default:
    return DynamicGenerationSchema(type: String.self)
  }
}

@available(macOS 26.0, *)
private func countTokensWithFallback(
  model: SystemLanguageModel,
  promptText: String,
  instructionsText: String?,
  schema: GenerationSchema?
) async -> Int {
  #if compiler(>=6.3)
  if #available(macOS 26.4, *) {
    do {
      var total = try await model.tokenCount(for: Prompt(promptText))
      if let inst = instructionsText, !inst.isEmpty {
        total += try await model.tokenCount(for: Instructions(inst))
      }
      if let sch = schema {
        total += try await model.tokenCount(for: sch)
      }
      return total
    } catch {
      // Fallback to char estimate below
    }
  }
  #endif
  let charCount = promptText.count + (instructionsText?.count ?? 0)
  return Int(ceil(Double(charCount) / 3.5))
}

@available(macOS 26.0, *)
private func countOutputTokensWithFallback(
  model: SystemLanguageModel,
  outputText: String
) async -> Int {
  #if compiler(>=6.3)
  if #available(macOS 26.4, *) {
    do {
      return try await model.tokenCount(for: Prompt(outputText))
    } catch {
      // Fallback to char estimate below
    }
  }
  #endif
  return Int(ceil(Double(outputText.count) / 3.5))
}

@available(macOS 26.0, *)
private func runProbe() -> Int32 {
  let model = SystemLanguageModel(
    useCase: .general,
    guardrails: .permissiveContentTransformations
  )
  let supportsLocale = model.supportsLocale(Locale.current)
  switch model.availability {
  case .available:
    writeJsonLine([
      "ok": true,
      "available": true,
      "reason": NSNull(),
      "contextSize": model.contextSize,
      "supportsLocale": supportsLocale,
    ])
    return 0
  case .unavailable(let reason):
    writeJsonLine([
      "ok": true,
      "available": false,
      "reason": unavailableReasonString(reason),
      "contextSize": model.contextSize,
      "supportsLocale": supportsLocale,
    ])
    return 0
  }
}

@available(macOS 26.0, *)
private func runGenerate() async -> Int32 {
  let stdinData = FileHandle.standardInput.readDataToEndOfFile()
  guard !stdinData.isEmpty,
        let req = try? JSONSerialization.jsonObject(with: stdinData) as? [String: Any] else {
    writeJsonLine([
      "ok": false,
      "errorCode": "INVALID_REQUEST",
      "error": "Expected JSON request object on stdin.",
    ])
    return 1
  }

  guard let promptText = req["prompt"] as? String else {
    writeJsonLine([
      "ok": false,
      "errorCode": "INVALID_REQUEST",
      "error": "Request missing required string 'prompt'.",
    ])
    return 1
  }

  let instructionsText = (req["instructions"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
  let model = SystemLanguageModel(
    useCase: .general,
    guardrails: .permissiveContentTransformations
  )

  if case .unavailable(let reason) = model.availability {
    let reasonStr = unavailableReasonString(reason)
    writeJsonLine([
      "ok": false,
      "errorCode": "MODEL_UNAVAILABLE",
      "reason": reasonStr,
      "error": "Apple FoundationModels system model is unavailable (\(reasonStr)).",
    ])
    return 2
  }

  var options = GenerationOptions()
  if let temp = (req["temperature"] as? NSNumber)?.doubleValue {
    options.temperature = temp
  }
  if let maxTokens = req["maxOutputTokens"] as? Int, maxTokens > 0 {
    options.maximumResponseTokens = maxTokens
  }

  let session: LanguageModelSession
  if let inst = instructionsText, !inst.isEmpty {
    session = LanguageModelSession(model: model, instructions: inst)
  } else {
    session = LanguageModelSession(model: model)
  }

  let responseFormat = req["responseFormat"] as? [String: Any]
  let formatType = (responseFormat?["type"] as? String) ?? "text"

  do {
    if formatType == "json", let rawSchema = responseFormat?["schema"] as? [String: Any] {
      let schemaName = (responseFormat?["name"] as? String) ?? "RootOutput"
      let rootDynamic = try buildDynamicSchema(from: rawSchema, nodeName: schemaName)
      let generationSchema = try GenerationSchema(root: rootDynamic, dependencies: [])
      let inputTokens = await countTokensWithFallback(
        model: model,
        promptText: promptText,
        instructionsText: instructionsText,
        schema: generationSchema
      )
      let response = try await session.respond(
        to: promptText,
        schema: generationSchema,
        includeSchemaInPrompt: true,
        options: options
      )
      let outputText = response.rawContent.jsonString
      let outputTokens = await countOutputTokensWithFallback(model: model, outputText: outputText)
      writeJsonLine([
        "ok": true,
        "text": outputText,
        "inputTokens": inputTokens,
        "outputTokens": outputTokens,
        "finishReason": "stop",
        "rawFinishReason": "stop",
      ])
      return 0
    }

    let effectivePrompt: String
    if formatType == "json" {
      effectivePrompt = promptText + "\n\nRespond with a valid JSON object only."
    } else {
      effectivePrompt = promptText
    }
    let inputTokens = await countTokensWithFallback(
      model: model,
      promptText: effectivePrompt,
      instructionsText: instructionsText,
      schema: nil
    )
    let response = try await session.respond(to: effectivePrompt, options: options)
    let outputText = response.content
    let outputTokens = await countOutputTokensWithFallback(model: model, outputText: outputText)
    writeJsonLine([
      "ok": true,
      "text": outputText,
      "inputTokens": inputTokens,
      "outputTokens": outputTokens,
      "finishReason": "stop",
      "rawFinishReason": "stop",
    ])
    return 0
  } catch {
    var finishReason = "error"
    var errorCode = "GENERATION_ERROR"
    var handled = false
    #if compiler(>=6.4)
    if #available(macOS 27.0, *), let lmErr = error as? LanguageModelError {
      handled = true
      switch lmErr {
      case .contextSizeExceeded:
        finishReason = "length"
        errorCode = "CONTEXT_WINDOW_EXCEEDED"
      case .guardrailViolation:
        finishReason = "content-filter"
        errorCode = "GUARDRAIL_VIOLATION"
      case .refusal:
        finishReason = "content-filter"
        errorCode = "REFUSAL"
      case .rateLimited:
        finishReason = "error"
        errorCode = "RATE_LIMITED"
      case .timeout:
        finishReason = "error"
        errorCode = "TIMEOUT"
      default:
        finishReason = "error"
        errorCode = "GENERATION_ERROR"
      }
    }
    #endif
    if !handled, let genErr = error as? LanguageModelSession.GenerationError {
      handled = true
      switch genErr {
      case .exceededContextWindowSize:
        finishReason = "length"
        errorCode = "CONTEXT_WINDOW_EXCEEDED"
      case .guardrailViolation:
        finishReason = "content-filter"
        errorCode = "GUARDRAIL_VIOLATION"
      case .refusal:
        finishReason = "content-filter"
        errorCode = "REFUSAL"
      case .assetsUnavailable:
        finishReason = "error"
        errorCode = "ASSETS_UNAVAILABLE"
      default:
        finishReason = "error"
        errorCode = "GENERATION_ERROR"
      }
    } else if !handled, error is SystemLanguageModel.Error {
      errorCode = "ASSETS_UNAVAILABLE"
    }
    writeJsonLine([
      "ok": false,
      "errorCode": errorCode,
      "finishReason": finishReason,
      "error": error.localizedDescription,
    ])
    return 3
  }
}

@main
struct AppleFMBridge {
  static func main() async {
    let args = CommandLine.arguments
    if #available(macOS 26.0, *) {
      if args.contains("--probe") {
        exit(runProbe())
      }
      let code = await runGenerate()
      exit(code)
    } else {
      let payload: [String: Any] = [
        "ok": false,
        "available": false,
        "errorCode": "UNSUPPORTED_OS",
        "reason": "requires_macos_26",
        "error": "Apple FoundationModels requires macOS 26.0 or newer.",
      ]
      if let data = try? JSONSerialization.data(withJSONObject: payload),
         let text = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
      }
      exit(args.contains("--probe") ? 0 : 2)
    }
  }
}

#else

private func writeUnsupportedJson(_ isProbe: Bool) {
  let payload: [String: Any] = [
    "ok": isProbe ? true : false,
    "available": false,
    "errorCode": "UNSUPPORTED_SDK",
    "reason": "foundation_models_unavailable",
    "error": "FoundationModels framework is not available in this SDK.",
  ]
  if let data = try? JSONSerialization.data(withJSONObject: payload),
     let text = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
  }
}

@main
struct AppleFMBridge {
  static func main() {
    let isProbe = CommandLine.arguments.contains("--probe")
    writeUnsupportedJson(isProbe)
    exit(isProbe ? 0 : 2)
  }
}

#endif
