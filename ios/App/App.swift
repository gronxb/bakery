// Adapted from create-bake-app 0.13.0 (Apache-2.0). Uses the packaged runtime and a local SQLite module.
import BakeNativeKit
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(_ application: UIApplication,
                   configurationForConnecting session: UISceneSession,
                   options: UIScene.ConnectionOptions) -> UISceneConfiguration {
    UISceneConfiguration(name: "Default", sessionRole: session.role)
  }
}

/// The whole app: a UIViewController hosting BakeNative's direct `BakeNativeRootView` for React (src/App.tsx).
final class RootViewController: UIViewController {
  private let rootView = BakeNativeRootView()

  override func loadView() {
    rootView.isAppRoot = true
    view = rootView
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    rootView.installScreenStack(in: self)
    rootView.registerModule(BakeryStore())
    registerBakeViews()
    for module in bakeRegistryModules() {
      rootView.registerModule(module)
    }
    guard let dir = Bundle.main.url(forResource: "Bundle", withExtension: nil) else { return }
    rootView.loadBundle(at: dir)
  }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?


  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    if let url = options.urlContexts.first?.url {
      BakeryStore.setPendingPairUrl(url)
    }
    guard let scene = scene as? UIWindowScene else { return }
    let window = UIWindow(windowScene: scene)
    let nav = UINavigationController(rootViewController: RootViewController())
    // Hide the empty navigation bar by default so headerless screens do not get a 44pt phantom top
    // inset; screens that mount `<Header>` reveal the bar via `BakeNativeRootView` / `BakeScreenStack`.
    nav.isNavigationBarHidden = true
    window.rootViewController = nav
    window.makeKeyAndVisible()
    self.window = window
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    if let url = URLContexts.first?.url {
      BakeryStore.setPendingPairUrl(url)
    }
  }

}
