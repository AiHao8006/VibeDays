#import <Cocoa/Cocoa.h>
#include <unistd.h>
#include <stdlib.h>
#include <signal.h>
#include <limits.h>
#include <string.h>
#include <libproc.h>
#import "BundledNode.h"

// Freeze each verified descendant before enumeration so it cannot spawn a new
// helper between enumeration and termination. This never scans by process name.
static void stopTree(pid_t pid, pid_t expectedParent) {
    if(pid<=1 || pid==getpid())return;
    struct proc_bsdinfo identity;
    if(proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&identity,sizeof(identity))!=sizeof(identity) || identity.pbi_ppid!=expectedParent)return;
    if(kill(pid,SIGSTOP)!=0)return;
    int count=proc_listchildpids(pid,NULL,0);
    if(count>0) {
        pid_t *children=calloc((size_t)count,sizeof(pid_t));
        int used=children?proc_listchildpids(pid,children,count*(int)sizeof(pid_t)):0;
        for(int i=0;i<used;i++)if(children[i]>0)stopTree(children[i],pid);
        free(children);
    }
    kill(pid,SIGKILL);
}

@interface VibeDaysTray : NSObject <NSApplicationDelegate>
@property NSStatusItem *item;
@property NSMenuItem *stateItem;
@property NSMenuItem *openItem;
@property NSMenuItem *configItem;
@property NSMenuItem *pauseItem;
@property NSMenuItem *restartItem;
@property NSMenuItem *quitItem;
@property NSTask *worker;
@property NSFileHandle *input;
@property NSMutableData *output;
@property NSString *root;
@property NSString *requestPath;
@property NSString *sourceId;
@property BOOL restartLaunch;
@property NSString *runtimeRoot;
@property NSString *lease;
@property NSMutableSet<NSString *> *leases;
@property NSString *phase;
@property BOOL chinese;
@property BOOL selfTest;
@property BOOL selfTestMenu;
@property BOOL stopping;
@property BOOL workPaused;
@property BOOL reused;
@property BOOL error;
@property BOOL allowTerminate;
@property BOOL workerTerminated;
@property BOOL stdoutEnded;
@property NSInteger exitCode;
@property NSInteger shutdownAttempts;
@property NSString *quitStartedAt;
@end

@implementation VibeDaysTray
- (NSString *)local:(NSString *)zh english:(NSString *)en { return self.chinese ? zh : en; }
- (void)applyLanguage {
    self.openItem.title = [self local:@"打开日记" english:@"Open diary"];
    self.configItem.title = [self local:@"打开配置文件" english:@"Open configuration file"];
    self.pauseItem.title = self.workPaused ? [self local:@"恢复后台任务" english:@"Resume background work"] : [self local:@"暂停后台任务" english:@"Pause background work"];
    self.quitItem.title = [self local:@"退出服务" english:@"Quit service"];
    self.restartItem.title = [self local:@"重启服务" english:@"Restart service"];
}
- (void)setPhase:(NSString *)phase message:(NSString *)message {
    self.phase = phase;
    NSString *brief = [[(message ?: @"") stringByReplacingOccurrencesOfString:@"\n" withString:@" "] stringByReplacingOccurrencesOfString:@"\r" withString:@" "];
    if (brief.length > 180) brief = [brief substringToIndex:180];
    self.stateItem.title = [@"VibeDays · " stringByAppendingString:brief];
    self.item.button.toolTip = self.stateItem.title;
}
- (void)attention {
    if(self.stopping)return;
    self.error = YES; self.stopping = NO; self.quitItem.enabled = YES;
    [self setPhase:@"error" message:[self local:@"请调用 VibeDays Skill，由 Agent 处理" english:@"Invoke the VibeDays Skill so an Agent can help"]];
    if (!self.selfTest) {
        // Native notification delivery can be disabled; the menu remains the source of status.
        NSUserNotification *notice = [NSUserNotification new]; notice.title = @"VibeDays"; notice.informativeText = self.stateItem.title;
        [[NSUserNotificationCenter defaultUserNotificationCenter] deliverNotification:notice];
    }
}
- (BOOL)useRuntime:(NSString *)value {
    if (![value isKindOfClass:NSString.class] || !value.isAbsolutePath) return NO;
    NSString *selected = value.stringByStandardizingPath;
    NSString *allowed = [self.root stringByAppendingPathComponent:@".local"];
    if (![selected isEqualToString:allowed] && ![selected hasPrefix:[allowed stringByAppendingString:@"/"]]) return NO;
    if (![selected.stringByResolvingSymlinksInPath isEqualToString:selected]) return NO;
    if (self.runtimeRoot && ![self.runtimeRoot isEqualToString:selected] && ![self.runtimeRoot isEqualToString:allowed]) return NO;
    NSError *error;
    if (![[NSFileManager defaultManager] createDirectoryAtPath:selected withIntermediateDirectories:YES attributes:nil error:&error]) return NO;
    self.runtimeRoot = selected;
    self.lease = [selected stringByAppendingPathComponent:[NSString stringWithFormat:@"native-tray-%d.json",getpid()]];
    NSDictionary *lease = @{ @"version":@1, @"pid":@(getpid()), @"application":@"vibedays-native-tray", @"startedAt":[NSISO8601DateFormatter.new stringFromDate:NSDate.date] };
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:lease options:0 error:&error];
    BOOL success=bytes && [bytes writeToFile:self.lease options:NSDataWritingAtomic error:&error];
    if(success)[self.leases addObject:self.lease];
    return success;
}
- (BOOL)supportedNode:(NSString *)candidate {
    if (![NSFileManager.defaultManager isExecutableFileAtPath:candidate]) return NO;
    @try {
        NSTask *probe = [NSTask new]; probe.executableURL = [NSURL fileURLWithPath:candidate]; probe.arguments = @[@"--version"];
        NSPipe *output = NSPipe.pipe; probe.standardOutput = output; probe.standardError = NSPipe.pipe;
        NSError *error; if (![probe launchAndReturnError:&error]) return NO;
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:3];
        while (probe.running && deadline.timeIntervalSinceNow > 0) [NSThread sleepForTimeInterval:0.02];
        if (probe.running) { [probe terminate]; return NO; }
        NSData *data = [output.fileHandleForReading readDataToEndOfFile];
        NSString *version = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if ([version hasPrefix:@"v"]) version = [version substringFromIndex:1];
        return probe.terminationStatus == 0 && [version componentsSeparatedByString:@"."].firstObject.integerValue >= 24;
    } @catch(NSException *exception) { return NO; }
}
- (NSString *)findNode:(NSDictionary *)request {
    if (VDHasBundledNode(self.root)) return VDBundledNode(self.root);
    NSString *bundleNode = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"Contents/Resources/runtime/node"];
    NSMutableArray *candidates = [NSMutableArray arrayWithArray:@[bundleNode,[self.root stringByAppendingPathComponent:@"runtime/node"]]];
    if (request[@"node"]) {
        if (![request[@"node"] isKindOfClass:NSString.class] || ![request[@"node"] isAbsolutePath]) return nil;
        [candidates addObject:request[@"node"]];
    }
    [candidates addObjectsFromArray:@[@"/opt/homebrew/bin/node",@"/usr/local/bin/node",@"/usr/bin/node"]];
    NSString *path = NSProcessInfo.processInfo.environment[@"PATH"] ?: @"";
    for (NSString *directory in [path componentsSeparatedByString:@":"]) if (directory.length) [candidates addObject:[directory stringByAppendingPathComponent:@"node"]];
    [candidates addObject:[NSHomeDirectory() stringByAppendingPathComponent:@".cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"]];
    for (NSString *candidate in candidates) if ([self supportedNode:candidate]) return candidate;
    return nil;
}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    self.chinese = [[NSLocale.preferredLanguages firstObject] hasPrefix:@"zh"];
    self.output = NSMutableData.data;
    self.root = [NSBundle.mainBundle.bundlePath stringByDeletingLastPathComponent];
    self.leases=NSMutableSet.set;
    BOOL initialLease=[self useRuntime:[self.root stringByAppendingPathComponent:@".local"]];
    NSArray *arguments = NSProcessInfo.processInfo.arguments;
    BOOL valid = YES;
    for (NSUInteger i=1; i<arguments.count; i++) {
        if ([arguments[i] isEqualToString:@"--request"] && i+1<arguments.count) self.requestPath = arguments[++i];
        else if ([arguments[i] isEqualToString:@"--self-test"]) self.selfTest = YES;
        else if ([arguments[i] isEqualToString:@"--self-test-menu"]) self.selfTestMenu = YES;
        else if ([arguments[i] isEqualToString:@"--restart"]) self.restartLaunch = YES;
        else if ([arguments[i] isEqualToString:@"--source"] && i+1<arguments.count) self.sourceId = arguments[++i];
        else if ([arguments[i] isEqualToString:@"--wait-for-exit"] && i+1<arguments.count) i++;
        else if (![arguments[i] hasPrefix:@"-psn_"]) valid = NO;
    }
    self.item = [[NSStatusBar systemStatusBar] statusItemWithLength:NSSquareStatusItemLength];
    NSImage *symbol = [[NSImage alloc] initWithContentsOfFile:[NSBundle.mainBundle pathForResource:@"tray-template" ofType:@"png"]];
    valid = valid && symbol != nil;
    symbol.size = NSMakeSize(18, 18); symbol.accessibilityDescription = @"VibeDays";
    symbol.template = YES; self.item.button.image = symbol;
    NSMenu *menu = [NSMenu new]; menu.autoenablesItems = NO;
    self.stateItem = [[NSMenuItem alloc] initWithTitle:@"VibeDays" action:nil keyEquivalent:@""]; self.stateItem.enabled = NO;
    self.openItem = [[NSMenuItem alloc] initWithTitle:@"" action:@selector(openDiary:) keyEquivalent:@""];
    self.configItem = [[NSMenuItem alloc] initWithTitle:@"" action:@selector(openConfig:) keyEquivalent:@""];
    self.pauseItem = [[NSMenuItem alloc] initWithTitle:@"" action:@selector(togglePause:) keyEquivalent:@""];
    self.restartItem = [[NSMenuItem alloc] initWithTitle:@"" action:@selector(restartService:) keyEquivalent:@""];
    self.quitItem = [[NSMenuItem alloc] initWithTitle:@"" action:@selector(quitService:) keyEquivalent:@"q"];
    for (NSMenuItem *item in @[self.openItem,self.configItem,self.pauseItem,self.restartItem,self.quitItem]) item.target = self;
    [menu addItem:self.stateItem]; [menu addItem:NSMenuItem.separatorItem]; [menu addItem:self.openItem]; [menu addItem:self.configItem]; [menu addItem:self.pauseItem]; [menu addItem:NSMenuItem.separatorItem]; [menu addItem:self.restartItem]; [menu addItem:self.quitItem]; self.item.menu = menu;
    [self applyLanguage]; [self setPhase:@"starting" message:[self local:@"正在启动…" english:@"Starting…"]];
    if (!valid || !initialLease || (self.selfTest && !self.requestPath) || (self.selfTestMenu && !self.selfTest)) { [self attention]; if (self.selfTest) [self finish:1]; return; }
    NSString *controller = [self.root stringByAppendingPathComponent:@"app/desktop-controller.mjs"];
    NSError *error; NSDictionary *request = @{};
    if (self.requestPath) {
        NSDictionary *attributes = [NSFileManager.defaultManager attributesOfItemAtPath:self.requestPath error:&error];
        NSData *data = attributes && [attributes[NSFileSize] unsignedLongLongValue] <= 131072 ? [NSData dataWithContentsOfFile:self.requestPath] : nil;
        id value = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:&error] : nil;
        if (![value isKindOfClass:NSDictionary.class]) { [self attention]; if(self.selfTest)[self finish:1]; return; }
        request = value;
        if (request[@"controller"] && ![request[@"controller"] isEqual:controller]) { [self attention]; if(self.selfTest)[self finish:1]; return; }
        if (request[@"runtimeRoot"] && ![self useRuntime:request[@"runtimeRoot"]]) { [self attention]; if(self.selfTest)[self finish:1]; return; }
    }
    NSString *node = [self findNode:request];
    if (!node || ![NSFileManager.defaultManager fileExistsAtPath:controller]) { [self attention]; if(self.selfTest)[self finish:1]; return; }
    self.worker = [NSTask new]; self.worker.executableURL = [NSURL fileURLWithPath:node]; self.worker.currentDirectoryURL = [NSURL fileURLWithPath:self.root];
    self.worker.arguments = self.requestPath ? @[controller,@"--request",self.requestPath] : @[controller];
    NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy]; environment[@"VIBEDAYS_NATIVE_PID"] = [NSString stringWithFormat:@"%d",getpid()]; environment[@"VIBEDAYS_DESKTOP_UI"] = @"macos-tray"; self.worker.environment = environment;
    if(self.restartLaunch) { environment[@"VIBEDAYS_DESKTOP_RESTART"]=@"1"; environment[@"VIBEDAYS_DESKTOP_SOURCE"]=self.sourceId ?: @""; self.worker.environment=environment; }
    NSPipe *input = NSPipe.pipe, *output = NSPipe.pipe, *errors = NSPipe.pipe;
    self.worker.standardInput = input; self.worker.standardOutput = output; self.worker.standardError = errors; self.input = input.fileHandleForWriting;
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(stdoutReady:) name:NSFileHandleReadCompletionNotification object:output.fileHandleForReading];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(stderrReady:) name:NSFileHandleReadCompletionNotification object:errors.fileHandleForReading];
    [output.fileHandleForReading readInBackgroundAndNotify]; [errors.fileHandleForReading readInBackgroundAndNotify];
    __weak VibeDaysTray *weakSelf = self;
    self.worker.terminationHandler = ^(NSTask *task) { dispatch_async(dispatch_get_main_queue(), ^{ VibeDaysTray *owner=weakSelf; owner.workerTerminated=YES; owner.exitCode=task.terminationStatus; [owner finishIfDrained]; }); };
    if (![self.worker launchAndReturnError:&error]) { self.worker=nil; [self attention]; if(self.selfTest)[self finish:1]; }
}
- (void)stdoutReady:(NSNotification *)notification {
    NSData *data = notification.userInfo[NSFileHandleNotificationDataItem];
    if (!data.length) { self.stdoutEnded=YES; [self finishIfDrained]; return; }
    [self.output appendData:data];
    if (self.output.length > 262144) { self.output.length=0; [self attention]; return; }
    while (YES) {
        const unsigned char *bytes = self.output.bytes; NSUInteger length=self.output.length, end=0;
        while(end<length && bytes[end]!='\n') end++;
        if(end==length) break;
        NSData *line=[self.output subdataWithRange:NSMakeRange(0,end)];
        [self.output replaceBytesInRange:NSMakeRange(0,end+1) withBytes:NULL length:0];
        NSDictionary *event=[NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
        if([event isKindOfClass:NSDictionary.class]) [self receive:event];
    }
    [notification.object readInBackgroundAndNotify];
}
- (void)stderrReady:(NSNotification *)notification { if ([notification.userInfo[NSFileHandleNotificationDataItem] length]) [notification.object readInBackgroundAndNotify]; }
- (void)receive:(NSDictionary *)event {
    NSString *type=event[@"type"];
    if([type isEqual:@"locale"]) { self.chinese=[event[@"locale"] isEqual:@"zh"]; [self applyLanguage]; return; }
    if([type isEqual:@"runtime"]) { if(![self useRuntime:event[@"runtimeRoot"]]) [self attention]; if([event[@"sourceId"] isKindOfClass:NSString.class])self.sourceId=event[@"sourceId"]; return; }
    if([type isEqual:@"service-control"]) { if([event[@"action"] isEqual:@"restart"]) [self restartService:nil]; else if([event[@"action"] isEqual:@"quit"]) [self quitService:nil]; return; }
    if([type isEqual:@"reused"]) { self.reused=YES; return; }
    if([type isEqual:@"exit"]) { if([event[@"code"] integerValue])self.error=YES; return; }
    if(![type isEqual:@"status"]) return;
    NSString *phase=event[@"state"] ?: @"running";
    if([phase isEqual:@"error"]) { [self attention]; if(self.selfTest && self.worker.running)[self quitService:nil]; return; }
    self.workPaused=[phase isEqual:@"paused"]; [self applyLanguage];
    [self setPhase:phase message:event[@"message"] ?: [self local:@"正在运行" english:@"Running"]];
    if([phase isEqual:@"draining"]) { self.stopping=YES; self.openItem.enabled=NO; self.configItem.enabled=NO; self.pauseItem.enabled=NO; self.quitItem.enabled=NO; }
    if(self.selfTest && ([phase isEqual:@"running"] || [phase isEqual:@"attention"])) {
        if(self.selfTestMenu) { self.selfTestMenu=NO; [self.item.menu performActionForItemAtIndex:[self.item.menu indexOfItem:self.openItem]]; [self.item.menu performActionForItemAtIndex:[self.item.menu indexOfItem:self.configItem]]; [self.item.menu performActionForItemAtIndex:[self.item.menu indexOfItem:self.pauseItem]]; [self send:@"resume"]; }
        [self quitService:nil];
    }
}
- (void)finishIfDrained {
    if(!self.workerTerminated || !self.stdoutEnded) return;
    if(self.stopping || self.reused || self.selfTest) [self finish:self.exitCode];
    else { self.worker=nil; self.openItem.enabled=NO; self.configItem.enabled=NO; [self attention]; }
}
- (void)send:(NSString *)command {
    if(!self.worker.running) { [self attention]; return; }
    @try { NSData *bytes=[[NSString stringWithFormat:@"{\"command\":\"%@\"}\n",command] dataUsingEncoding:NSUTF8StringEncoding]; [self.input writeData:bytes]; }
    @catch(NSException *exception) { [self attention]; }
}
- (void)openDiary:(id)sender { [self send:@"open"]; }
- (void)openConfig:(id)sender { [self send:@"open-config"]; }
- (void)togglePause:(id)sender { [self send:self.workPaused ? @"resume" : @"pause"]; }
- (void)restartService:(id)sender {
    if(self.stopping || self.reused)return;
    NSTask *replacement=NSTask.new;
    replacement.executableURL=[NSURL fileURLWithPath:NSBundle.mainBundle.executablePath];
    NSMutableArray *arguments=[NSMutableArray arrayWithArray:@[@"--wait-for-exit",[NSString stringWithFormat:@"%d",getpid()],@"--restart"]];
    if(self.sourceId)[arguments addObjectsFromArray:@[@"--source",self.sourceId]];
    replacement.arguments=arguments;
    replacement.standardInput=NSFileHandle.fileHandleWithNullDevice;
    replacement.standardOutput=NSFileHandle.fileHandleWithNullDevice;
    replacement.standardError=NSFileHandle.fileHandleWithNullDevice;
    NSError *error;
    if(![replacement launchAndReturnError:&error]) { [self attention]; return; }
    [self quitService:nil];
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
    [self send:@"open"];
    return NO;
}
- (void)quitService:(id)sender {
    if(self.stopping)return;
    self.stopping=YES; self.shutdownAttempts++; self.openItem.enabled=NO; self.configItem.enabled=NO; self.pauseItem.enabled=NO; self.quitItem.enabled=NO;
    self.restartItem.enabled=NO;
    NSISO8601DateFormatter *clock=NSISO8601DateFormatter.new;
    clock.formatOptions=NSISO8601DateFormatWithInternetDateTime|NSISO8601DateFormatWithFractionalSeconds;
    self.quitStartedAt=[clock stringFromDate:NSDate.date];
    [self writeSelfTest:NO code:0];
    NSTask *owned=self.worker;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,1900*NSEC_PER_MSEC),dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
        if(owned.running)stopTree(owned.processIdentifier,getpid());
        _exit(0);
    });
    if(!self.worker.running) { [self finish:self.error?1:0]; return; }
    [self setPhase:@"draining" message:[self local:@"正在退出…" english:@"Quitting…"]];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{ [self send:@"shutdown"]; });
}
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    if(self.allowTerminate || !self.worker.running)return NSTerminateNow;
    [self quitService:nil]; return NSTerminateCancel;
}
- (void)writeSelfTest:(BOOL)finished code:(NSInteger)code {
    if(self.selfTest && self.runtimeRoot) {
        // AppKit can keep a status-item host for more than one display. Count
        // every ordinary main/log/dialog/floating window at every level; only
        // verified, non-key/non-main system status-bar hosts are exempt.
        NSWindow *statusHost=self.item.button.window;
        NSUInteger visibleWindows=0;
        NSMutableArray *observedWindows=NSMutableArray.array;
        for(NSWindow *window in NSApp.windows) {
            BOOL isStatusHost=window==statusHost ||
                ([NSStringFromClass(window.class) isEqualToString:@"NSStatusBarWindow"] &&
                 window.level==NSStatusWindowLevel && !window.canBecomeKeyWindow && !window.canBecomeMainWindow);
            if(window.visible && !isStatusHost)visibleWindows++;
            [observedWindows addObject:@{@"class":NSStringFromClass(window.class),@"visible":@(window.visible),@"level":@(window.level),@"isStatusItemHost":@(isStatusHost),@"canBecomeKey":@(window.canBecomeKeyWindow),@"canBecomeMain":@(window.canBecomeMainWindow)}];
        }
        NSDictionary *report=@{@"visibleWindows":@(visibleWindows),@"observedWindows":observedWindows,@"actions":@[@"open",@"open-config",@"shutdown"],@"shutdownAttempts":@(self.shutdownAttempts),@"phase":self.phase?:@"",@"workerExitCode":self.workerTerminated?@(code):NSNull.null,@"workerExited":@(self.workerTerminated),@"finished":@(finished),@"quitStartedAt":self.quitStartedAt?:@""};
        [[NSJSONSerialization dataWithJSONObject:report options:0 error:nil] writeToFile:[self.runtimeRoot stringByAppendingPathComponent:@"native-self-test.json"] atomically:YES];
    }
}
- (void)finish:(NSInteger)code {
    [self writeSelfTest:YES code:code];
    for(NSString *lease in self.leases)[NSFileManager.defaultManager removeItemAtPath:lease error:nil];
    [NSStatusBar.systemStatusBar removeStatusItem:self.item]; self.allowTerminate=YES;
    [NSApp stop:nil]; exit((int)code);
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if(argc>=3 && strcmp(argv[1],"--wait-for-exit")==0) {
            char *end=NULL; long previous=strtol(argv[2],&end,10);
            if(!end || *end || previous<=1 || previous>INT_MAX)return 1;
            for(int attempt=0;attempt<500 && kill((pid_t)previous,0)==0;attempt++)usleep(20000);
            if(kill((pid_t)previous,0)==0)return 1;
        }
        NSApplication *application=NSApplication.sharedApplication;
        VibeDaysTray *delegate=[VibeDaysTray new]; application.delegate=delegate;
        [application run];
    }
    return 0;
}
