{
  "targets": [{
    "target_name": "rawdesk_owner",
    "sources": ["binding.cc"],
    "include_dirs": ["<(INTERMEDIATE_DIR)"],
    "actions": [{
      "action_name": "embed_owner_review",
      "inputs": ["embed-review.cjs", "../../../contracts/target/src/base.js", "../../../contracts/target/src/owner.js", "../../target/src/native-owner/review.js", "../../target/src/native-owner/settings-review.js"],
      "outputs": ["<(INTERMEDIATE_DIR)/review-source.h"],
      "action": ["node", "embed-review.cjs", "<@(_outputs)"]
    }],
    "defines": ["NAPI_VERSION=9"],
    "conditions": [
      ["OS=='win'", {
        "sources": ["windows.cc"],
        "defines": ["UNICODE", "_UNICODE", "NOMINMAX", "WIN32_LEAN_AND_MEAN"],
        "msvs_settings": {"VCCLCompilerTool": {"ExceptionHandling": 1, "AdditionalOptions": ["/std:c++20", "/utf-8"]}},
        "libraries": ["Advapi32.lib", "Crypt32.lib", "User32.lib", "WindowsApp.lib"]
      }],
      ["OS=='linux'", {
        "sources": ["linux.cc"],
        "cflags!": ["-fno-exceptions"],
        "cflags_cc!": ["-fno-exceptions"],
        "cflags_cc": ["-std=c++20", "-fexceptions", "<!@(pkg-config --cflags libsecret-1 polkit-gobject-1)"],
        "libraries": ["<!@(pkg-config --libs libsecret-1 polkit-gobject-1)"]
      }]
    ]
  }]
}
