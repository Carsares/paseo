import { useLocalSearchParams } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { parseScheduleWorkbenchRouteParams } from "@/schedules/schedule-workbench-route";
import { SchedulesScreen } from "@/screens/schedules-screen";

export default function SchedulesRoute() {
  const rawParams = useLocalSearchParams<{
    serverId?: string | string[];
    scheduleId?: string | string[];
    runId?: string | string[];
    view?: string | string[];
  }>();
  const routeParams = parseScheduleWorkbenchRouteParams(rawParams);

  return (
    <HostRouteBootstrapBoundary>
      <SchedulesScreen routeParams={routeParams} />
    </HostRouteBootstrapBoundary>
  );
}
