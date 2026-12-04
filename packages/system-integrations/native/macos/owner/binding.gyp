{
  'targets': [{
    'target_name': 'owner_proof',
    'product_name': 'owner-proof',
    'sources': [
      'owner-proof.mm',
      '../key-agent/Sources/KeyAgentIPC/client.c',
      '../key-agent/Sources/KeyAgentIPC/paths.c',
    ],
    'include_dirs': ['../key-agent/Sources/KeyAgentIPC/include'],
    'defines': ['NAPI_VERSION=8'],
    'xcode_settings': {
      'CLANG_ENABLE_OBJC_ARC': 'YES',
      'GCC_ENABLE_CPP_EXCEPTIONS': 'YES',
      'MACOSX_DEPLOYMENT_TARGET': '12.0',
      'OTHER_CPLUSPLUSFLAGS': ['-std=c++17'],
    },
    'link_settings': { 'libraries': ['-framework Foundation', '-framework CoreFoundation', '-framework Security'] },
  }],
}
