#!/usr/bin/env ruby
# frozen_string_literal: true

# ios_alert_receipt.rb: put the alert receipt extension into the generated customer iOS project
# (docs/mobile/alert-receipts.md). scripts/mobile/bootstrap-ios.sh runs it, through the Ruby CocoaPods runs on
# (it needs the xcodeproj gem), only when WAVES_IOS_ALERT_RECEIPT=1. Safe to run again.
#
#   ruby ios_alert_receipt.rb <client/ios/App> <client/resources/alert-receipt>
#
# It copies the tracked Swift source, makes the WavesAlertReceipt notification service extension with the App
# target's iOS floor, version, build number and signing team, and embeds it in the app.

require "fileutils"
require "xcodeproj"

EXTENSION = "WavesAlertReceipt"
SOURCE = "NotificationService.swift"
# One phase holds every extension of the app: the Lock Screen visit card uses it too (ios_visit_card.rb).
EMBED_PHASE = "Embed Foundation Extensions"
# App Store Connect refuses an extension whose version or build number differs from its app's.
MIRRORED_SETTINGS = %w[MARKETING_VERSION CURRENT_PROJECT_VERSION DEVELOPMENT_TEAM CODE_SIGN_STYLE SWIFT_VERSION TARGETED_DEVICE_FAMILY IPHONEOS_DEPLOYMENT_TARGET].freeze

project_dir, sources_dir = ARGV
abort("usage: ios_alert_receipt.rb <client/ios/App> <client/resources/alert-receipt>") unless project_dir && sources_dir

project = Xcodeproj::Project.open(File.join(project_dir, "App.xcodeproj"))
app = project.targets.find { |target| target.name == "App" } or abort("no App target")
bundle_id = app.build_configurations.map { |config| config.build_settings["PRODUCT_BUNDLE_IDENTIFIER"] }.compact.uniq
abort("the App target needs one literal PRODUCT_BUNDLE_IDENTIFIER") unless bundle_id.length == 1 && !bundle_id[0].include?("$")
floor = app.build_configurations.map { |config| config.build_settings["IPHONEOS_DEPLOYMENT_TARGET"] }.compact.uniq
abort("the App target needs one IPHONEOS_DEPLOYMENT_TARGET") unless floor.length == 1

extension_dir = File.join(project_dir, EXTENSION)
FileUtils.mkdir_p(extension_dir)
[SOURCE, "Info.plist"].each { |name| FileUtils.cp(File.join(sources_dir, name), File.join(extension_dir, name)) }

extension = project.targets.find { |target| target.name == EXTENSION } ||
            project.new_target(:app_extension, EXTENSION, :ios, floor[0], nil, :swift)
group = project.main_group[EXTENSION] || project.main_group.new_group(EXTENSION, EXTENSION)
source, = [SOURCE, "Info.plist"].map { |name| group.files.find { |file| file.path == name } || group.new_reference(name) }
phase = extension.source_build_phase
phase.add_file_reference(source, true) unless phase.files_references.include?(source)

extension.build_configurations.each do |config|
  app_config = app.build_configurations.find { |candidate| candidate.name == config.name } or abort("App has no #{config.name} configuration")
  settings = config.build_settings
  settings["PRODUCT_NAME"] = "$(TARGET_NAME)"
  settings["PRODUCT_BUNDLE_IDENTIFIER"] = "#{bundle_id[0]}.AlertReceipt"
  settings["INFOPLIST_FILE"] = "#{EXTENSION}/Info.plist"
  settings["GENERATE_INFOPLIST_FILE"] = "NO"
  settings["SKIP_INSTALL"] = "YES"
  settings["LD_RUNPATH_SEARCH_PATHS"] = ["$(inherited)", "@executable_path/Frameworks", "@executable_path/../../Frameworks"]
  MIRRORED_SETTINGS.each do |key|
    value = app_config.build_settings[key]
    if value.nil? then settings.delete(key) else settings[key] = value end
  end
  settings["SWIFT_VERSION"] ||= "5.0"
end

# Right after the app's resources: placed after the CocoaPods script phases, Xcode reports a dependency cycle.
embed = app.copy_files_build_phases.find { |candidate| candidate.name == EMBED_PHASE } || app.new_copy_files_build_phase(EMBED_PHASE)
embed.symbol_dst_subfolder_spec = :plug_ins
unless embed.files_references.include?(extension.product_reference)
  embed.add_file_reference(extension.product_reference, true).settings = { "ATTRIBUTES" => ["RemoveHeadersOnCopy"] }
end
app.build_phases.move(embed, app.build_phases.index(app.resources_build_phase) + 1)
app.add_dependency(extension) unless app.dependencies.any? { |dependency| dependency.target == extension }
project.save

puts "Alert receipts: #{EXTENSION} (iOS #{floor[0]}+, #{bundle_id[0]}.AlertReceipt) embedded"
