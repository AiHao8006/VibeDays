#import "BundledNode.h"
#import <CommonCrypto/CommonDigest.h>
#include <sys/stat.h>

static BOOL ordinary(NSString *path) {
    NSString *current=@"/";
    for(NSString *part in path.pathComponents) {
        if([part isEqual:@"/"])continue;
        current=[current stringByAppendingPathComponent:part];
        struct stat st;
        if(lstat(current.fileSystemRepresentation,&st)==0) { if(S_ISLNK(st.st_mode))return NO; }
        else if(errno!=ENOENT)return NO;
    }
    return YES;
}
static BOOL run(NSString *tool, NSArray *arguments, NSTimeInterval seconds) {
    @try {
        NSTask *task=NSTask.new; task.executableURL=[NSURL fileURLWithPath:tool]; task.arguments=arguments;
        task.standardOutput=NSFileHandle.fileHandleWithNullDevice; task.standardError=NSFileHandle.fileHandleWithNullDevice;
        if(![task launchAndReturnError:nil])return NO;
        NSDate *end=[NSDate dateWithTimeIntervalSinceNow:seconds];
        while(task.running && end.timeIntervalSinceNow>0)[NSThread sleepForTimeInterval:0.02];
        if(task.running){[task terminate];[task waitUntilExit];return NO;}
        return task.terminationStatus==0;
    } @catch(NSException *e){return NO;}
}
static BOOL verified(NSString *file, NSDictionary *expected) {
    if(!ordinary(file))return NO;
    struct stat st;
    if(lstat(file.fileSystemRepresentation,&st)!=0 || !S_ISREG(st.st_mode) || st.st_size!=[expected[@"bytes"] longLongValue])return NO;
    NSInputStream *input=[NSInputStream inputStreamWithFileAtPath:file]; [input open];
    CC_SHA256_CTX context; CC_SHA256_Init(&context); uint8_t buffer[65536]; NSInteger length;
    while((length=[input read:buffer maxLength:sizeof(buffer)])>0)CC_SHA256_Update(&context,buffer,(CC_LONG)length);
    [input close]; if(length<0)return NO;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH]; CC_SHA256_Final(digest,&context);
    NSMutableString *hash=NSMutableString.string; for(int i=0;i<CC_SHA256_DIGEST_LENGTH;i++)[hash appendFormat:@"%02x",digest[i]];
    return [hash isEqual:expected[@"sha256"]];
}
static NSDictionary *manifest(NSString *root) {
    NSString *file=[root stringByAppendingPathComponent:@"runtime/bundle-manifest.json"];
    if(!ordinary(file))return nil;
    NSData *data=[NSData dataWithContentsOfFile:file];
    if(!data || data.length>131072)return nil;
    id value=[NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    return [value isKindOfClass:NSDictionary.class]?value:nil;
}
BOOL VDHasBundledNode(NSString *root) {
    // Presence pins this path: damaged bundles must not silently use a system Node.
    return [NSFileManager.defaultManager fileExistsAtPath:[root stringByAppendingPathComponent:@"runtime/archives"]];
}
NSString *VDBundledNode(NSString *root) {
#if defined(__arm64__)
    NSString *arch=@"arm64", *pinned=@"aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a";
#else
    NSString *arch=@"x64", *pinned=@"d5e336d588c45be0c37dbd52cc29895593009ca4997a77a1fd02815131ed0e52";
#endif
    NSDictionary *all=manifest(root), *entry=all[@"archives"][[ @"darwin-" stringByAppendingString:arch]];
    NSString *base=[NSString stringWithFormat:@"node-v24.22.2-darwin-%@",arch];
    NSString *filename=[base stringByAppendingString:@".tar.gz"], *member=[base stringByAppendingString:@"/bin/node"], *license=[base stringByAppendingString:@"/LICENSE"];
    if(![all[@"node_version"] isEqual:@"24.22.2"] || ![entry[@"file"] isEqual:filename] || ![entry[@"sha256"] isEqual:pinned] || ![entry[@"member"] isEqual:member] || ![entry[@"license"] isEqual:license])return nil;
    NSString *archive=[root stringByAppendingPathComponent:[@"runtime/archives" stringByAppendingPathComponent:filename]];
    if(![entry[@"archive_file"][@"sha256"] isEqual:pinned] || !verified(archive,entry[@"archive_file"]))return nil;
    NSString *cache=[root stringByAppendingPathComponent:@".local/bundled-node"], *target=[cache stringByAppendingPathComponent:[@"darwin-" stringByAppendingString:arch]];
    NSString *binary=[target stringByAppendingPathComponent:member];
    if(!ordinary(target))return nil;
    if([NSFileManager.defaultManager fileExistsAtPath:target]) {
        return verified(binary,entry[@"binary"]) && verified([target stringByAppendingPathComponent:license],entry[@"license_file"])?binary:nil;
    }
    if(!ordinary(cache) || ![NSFileManager.defaultManager createDirectoryAtPath:cache withIntermediateDirectories:YES attributes:nil error:nil])return nil;
    NSString *temporary=[cache stringByAppendingPathComponent:[@"extract-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    if(![NSFileManager.defaultManager createDirectoryAtPath:temporary withIntermediateDirectories:NO attributes:nil error:nil])return nil;
    BOOL ok=run(@"/usr/bin/tar",@[@"-xf",archive,@"-C",temporary,member,license],60);
    NSString *candidate=[temporary stringByAppendingPathComponent:member];
    ok=ok && verified(candidate,entry[@"binary"]) && verified([temporary stringByAppendingPathComponent:license],entry[@"license_file"]);
    if(ok) {
        chmod(candidate.fileSystemRepresentation,0755);
        // Install atomically; another opener may already have installed the same bytes.
        [NSFileManager.defaultManager moveItemAtPath:temporary toPath:target error:nil];
        ok=verified(binary,entry[@"binary"]) && verified([target stringByAppendingPathComponent:license],entry[@"license_file"]);
    }
    [NSFileManager.defaultManager removeItemAtPath:temporary error:nil];
    return ok?binary:nil;
}
