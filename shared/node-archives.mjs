// Pinned official distribution inputs shared by build and verification tools.
export const NODE_VERSION='24.22.2';
export const NODE_ARCHIVES=Object.freeze({
  'win32-x64':{file:'node-v24.22.2-win-x64.zip',sha256:'ca1bff5d8ead13c9f2ea404a176db46bd430704d5b5113734049fa365e7799e2',member:'node-v24.22.2-win-x64/node.exe',license:'node-v24.22.2-win-x64/LICENSE'},
  'darwin-arm64':{file:'node-v24.22.2-darwin-arm64.tar.gz',sha256:'aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a',member:'node-v24.22.2-darwin-arm64/bin/node',license:'node-v24.22.2-darwin-arm64/LICENSE'},
  'darwin-x64':{file:'node-v24.22.2-darwin-x64.tar.gz',sha256:'d5e336d588c45be0c37dbd52cc29895593009ca4997a77a1fd02815131ed0e52',member:'node-v24.22.2-darwin-x64/bin/node',license:'node-v24.22.2-darwin-x64/LICENSE'},
});
