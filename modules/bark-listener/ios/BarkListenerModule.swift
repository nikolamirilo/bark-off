import ExpoModulesCore

struct StartOptions: Record {
  @Field var classify: Bool = true
  // Android-only options, accepted here so the JS call is identical.
  @Field var foregroundService: Bool = true
  @Field var notificationTitle: String = ""
  @Field var notificationText: String = ""
}

public class BarkListenerModule: Module {
  private var engine: BarkListenerEngine?

  private func ensureEngine() -> BarkListenerEngine {
    if let engine = engine {
      return engine
    }
    let created = BarkListenerEngine { [weak self] name, body in
      self?.sendEvent(name, body)
    }
    engine = created
    return created
  }

  public func definition() -> ModuleDefinition {
    Name("BarkListener")

    Events("onFrame", "onClassification", "onVolumeChange", "onStatus")

    AsyncFunction("start") { (options: StartOptions) throws -> [String: Any] in
      return try self.ensureEngine().start(classify: options.classify)
    }

    AsyncFunction("stop") { () -> Void in
      self.engine?.stop()
    }

    AsyncFunction("loadClip") { (key: String, uri: String) throws -> Void in
      try self.ensureEngine().loadClip(key: key, uri: uri)
    }

    AsyncFunction("playClip") { (key: String) -> Bool in
      return self.engine?.playClip(key: key) ?? false
    }

    AsyncFunction("stopClip") { () -> Void in
      self.engine?.stopClip()
    }

    AsyncFunction("unloadClips") { () -> Void in
      self.engine?.unloadClips()
    }

    Function("isRunning") { () -> Bool in
      return self.engine?.isRunning ?? false
    }

    OnDestroy {
      self.engine?.release()
      self.engine = nil
    }
  }
}
