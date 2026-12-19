-- No crash reports to Sentry, and no update checks: Homebrew updates it (brew upgrade --cask --greedy hammerspoon).
hs.uploadCrashData(false)
hs.automaticallyCheckForUpdates(false)
-- Start at login, so the key survives a reboot.
hs.autoLaunch(true)

-- The AI Crowd's next-todo key. ⌃⌘J starts you on your next todo (POST /api/todos/next).
-- The server says the action in a cmux notification, so this only speaks up when the server doesn't answer.
hs.hotkey.bind({ "ctrl", "cmd" }, "J", function()
  -- app= tells the server which app is in front: in any app but cmux, you're in no session.
  local app = hs.application.frontmostApplication()
  local url = "http://localhost:4747/api/todos/next?app=" .. hs.http.encodeForQuery(app and app:bundleID() or "")
  hs.http.asyncPost(url, "", nil, function(status)
    if status ~= 200 then
      hs.alert.show(status < 0 and "The AI Crowd isn't running on port 4747" or ("The AI Crowd answered " .. status))
    end
  end)
end)
