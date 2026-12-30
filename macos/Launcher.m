#import <Cocoa/Cocoa.h>
#include <unistd.h>

int main(void) {
  @autoreleasepool {
    NSString *base = NSBundle.mainBundle.bundlePath;
    NSTask *service = [NSTask new];
    service.executableURL = [NSURL fileURLWithPath:[base stringByAppendingPathComponent:@"Contents/Helpers/node"]];
    service.currentDirectoryURL = [NSURL fileURLWithPath:[base stringByAppendingPathComponent:@"Contents/Resources/Companion"]];
    service.arguments = @[@"server.ts"];
    NSPipe *channel = [NSPipe pipe];
    service.standardOutput = channel;
    NSError *error = nil;
    if ([service launchAndReturnError:&error]) {
      NSData *data = [channel.fileHandleForReading readDataOfLength:1];
      if ([data isEqualToData:[@"R" dataUsingEncoding:NSUTF8StringEncoding]]) {
        const char *bin = [[base stringByAppendingPathComponent:@"Contents/MacOS/Bakery"] fileSystemRepresentation];
        execl(bin, bin, NULL);
      }
      if (service.running) [service terminate];
    }
    [NSApplication sharedApplication];
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Bakery could not start";
    alert.informativeText = error.localizedDescription ?: @"Check whether another Bakery preview is already using port 4387, then reopen the app.";
    [alert runModal];
  }
  return 1;
}
