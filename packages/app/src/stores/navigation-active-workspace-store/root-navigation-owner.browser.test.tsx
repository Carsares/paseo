import { act, useCallback, useLayoutEffect, type ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import {
  BaseNavigationContainer,
  createNavigationContainerRef,
  createNavigatorFactory,
  StackActions,
  StackRouter,
  type RouteProp,
  useNavigationBuilder,
  useRoute,
} from "expo-router/react-navigation";
import { afterEach, expect, it, vi } from "vitest";
import {
  useRootWorkspaceNavigationOwner,
  useWorkspaceNavigationFocus,
  WorkspaceNavigationOwnerContext,
} from "./index";
import { watchWorkspaceNavigation } from "./navigation";

const workspaceRoute = "workspace/[workspaceId]/index";
const source = { serverId: "source-host", workspaceId: "source" };
const destination = { serverId: "destination-host", workspaceId: "destination" };

function FocusedTestRoute({ children }: { children: ReactNode }) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, {
    children,
  });
  return (
    <NavigationContent>{descriptors[state.routes[state.index]!.key]!.render()}</NavigationContent>
  );
}

const TestStack = createNavigatorFactory(FocusedTestRoute)();

afterEach(cleanup);

it.each(["root unmount", "route exit", "target claim"] as const)(
  "keeps authorization after the source route unmounts until %s",
  async (end) => {
    const navigation = createNavigationContainerRef();
    let claim = () => {};
    const release = vi.fn(() => claim());
    const sourceUnmounted = vi.fn();

    function Source() {
      const owner = useWorkspaceNavigationFocus();
      useLayoutEffect(() => sourceUnmounted, []);
      const openAuthorization = useCallback(() => {
        const stopRoute = watchWorkspaceNavigation(owner, source, destination, release);
        const stopOwner = owner.onDispose(release);
        claim = () => {
          stopRoute();
          stopOwner();
        };
        navigation.dispatch(StackActions.replace(workspaceRoute, destination));
      }, [owner]);
      return (
        <button type="button" onClick={openAuthorization}>
          Open authorization
        </button>
      );
    }

    function TargetTab() {
      useLayoutEffect(() => {
        claim();
        return release;
      }, []);
      return <div>Original authorization</div>;
    }

    function Workspace({ showTargetTab }: { showTargetTab: boolean }) {
      const route = useRoute<RouteProp<{ [workspaceRoute]: typeof source }>>();
      if (route.params.workspaceId === source.workspaceId) return <Source />;
      return showTargetTab ? <TargetTab /> : <div>Waiting for the tab</div>;
    }

    function Root({ showTargetTab = false }: { showTargetTab?: boolean }) {
      const owner = useRootWorkspaceNavigationOwner(navigation);
      return (
        <WorkspaceNavigationOwnerContext.Provider value={owner}>
          <BaseNavigationContainer ref={navigation}>
            <TestStack.Navigator>
              <TestStack.Screen name={workspaceRoute} initialParams={source}>
                {() => <Workspace showTargetTab={showTargetTab} />}
              </TestStack.Screen>
              <TestStack.Screen name="settings">{() => <div>Settings</div>}</TestStack.Screen>
            </TestStack.Navigator>
          </BaseNavigationContainer>
        </WorkspaceNavigationOwnerContext.Provider>
      );
    }

    const view = render(<Root />);
    await act(async () => view.getByRole("button", { name: "Open authorization" }).click());
    expect(view.getByText("Waiting for the tab")).toBeVisible();
    expect(sourceUnmounted).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();

    if (end === "root unmount") {
      view.unmount();
      expect(release).toHaveBeenCalledTimes(1);
      return;
    }
    if (end === "route exit") {
      await act(async () => navigation.dispatch(StackActions.replace("settings")));
      expect(view.getByText("Settings")).toBeVisible();
      expect(release).toHaveBeenCalledTimes(1);
    } else {
      view.rerender(<Root showTargetTab />);
      expect(view.getByText("Original authorization")).toBeVisible();
      expect(release).not.toHaveBeenCalled();
    }
    view.unmount();
    expect(release).toHaveBeenCalledTimes(1);
  },
);
