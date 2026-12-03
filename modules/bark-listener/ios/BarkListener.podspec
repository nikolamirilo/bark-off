Pod::Spec.new do |s|
  s.name           = 'BarkListener'
  s.version        = '1.0.0'
  s.summary        = 'Microphone capture, dog-sound classification and clip playback for BarkOff'
  s.description    = 'Native PCM capture with per-50ms RMS levels, Apple SoundAnalysis dog classification, and calming clip playback.'
  s.author         = 'Reactify Solutions'
  s.homepage       = 'https://docs.expo.dev/modules/'
  s.license        = 'UNLICENSED'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'SoundAnalysis'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,swift}"
end
