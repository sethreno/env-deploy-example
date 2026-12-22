const NON_TERMINAL_STATES = new Set([
  "queued",
  "waiting",
  "pending",
  "in_progress",
]);

const RUN_CONCLUSION_TO_STATE = {
  success: "success",
  failure: "failure",
  timed_out: "failure",
  startup_failure: "failure",
  cancelled: "error",
};

export class GitHubService {
  constructor(authManager) {
    this.authManager = authManager;
  }

  async fetchEnvironmentDeployment(repository, environment) {
    const token = this.authManager.getStoredToken();
    const headers = {
      Accept: "application/vnd.github.v3+json",
      ...(token && { Authorization: `Bearer ${token}` }),
    };

    try {
      // Fetch deployments
      const deploymentResponse = await fetch(
        `https://api.github.com/repos/${repository.owner}/${repository.repo}/deployments?environment=${environment}`,
        { headers }
      );

      if (deploymentResponse.status === 401) {
        throw new Error("Authentication failed. Please check your token.");
      }

      if (!deploymentResponse.ok) {
        throw new Error(
          `Failed to fetch deployment data for ${repository.repo}/${environment}`
        );
      }

      const deployments = await deploymentResponse.json();

      if (deployments.length === 0) {
        return null;
      }

      const deployment = deployments[0];

      // Fetch the status for this deployment
      const statusResponse = await fetch(
        `https://api.github.com/repos/${repository.owner}/${repository.repo}/deployments/${deployment.id}/statuses`,
        { headers }
      );

      if (!statusResponse.ok) {
        console.warn(`Failed to fetch status for deployment ${deployment.id}`);
      }

      const statuses = await statusResponse.json();
      const latestStatus = statuses.length > 0 ? statuses[0] : null;

      // Extract run_id from workflow_url if available
      let run_id = null;
      if (deployment.payload && deployment.payload.workflow_run) {
        run_id = deployment.payload.workflow_run;
      } else if (latestStatus && latestStatus.target_url) {
        // Try to extract run_id from the target_url
        const match = latestStatus.target_url.match(/\/actions\/runs\/(\d+)/);
        if (match) {
          run_id = match[1];
        }
      }

      let status = latestStatus
        ? {
            state: latestStatus.state,
            description: latestStatus.description,
            target_url: latestStatus.target_url,
            created_at: latestStatus.created_at,
          }
        : null;

      // A workflow can finish without ever posting a final deployment status,
      // leaving it stuck as queued/in_progress. The workflow run is the source of truth.
      if (run_id && (!status || NON_TERMINAL_STATES.has(status.state))) {
        const runState = await this.fetchRunState(repository, run_id, headers);
        if (runState) {
          status = { ...(status || {}), ...runState };
        }
      }

      return {
        ...deployment,
        status,
        run_id,
        repository,
      };
    } catch (error) {
      console.error("Error fetching deployment:", error);
      throw error;
    }
  }

  async fetchRunState(repository, run_id, headers) {
    try {
      const response = await fetch(
        `https://api.github.com/repos/${repository.owner}/${repository.repo}/actions/runs/${run_id}`,
        { headers }
      );
      if (!response.ok) {
        return null;
      }

      const run = await response.json();
      if (run.status !== "completed") {
        return null;
      }

      const state = RUN_CONCLUSION_TO_STATE[run.conclusion] || "error";
      return {
        state,
        description: `${state} (workflow run ${run.conclusion})`,
        created_at: run.updated_at,
      };
    } catch (error) {
      console.warn(`Failed to fetch workflow run ${run_id}:`, error);
      return null;
    }
  }

  async fetchTagForSha(repository, sha) {
    const token = this.authManager.getStoredToken();
    const headers = {
      Accept: "application/vnd.github.v3+json",
      ...(token && { Authorization: `Bearer ${token}` }),
    };

    try {
      // Fetch tags for the repository
      const tagsResponse = await fetch(
        `https://api.github.com/repos/${repository.owner}/${repository.repo}/tags`,
        { headers }
      );

      if (!tagsResponse.ok) {
        console.warn(
          `Failed to fetch tags for ${repository.owner}/${repository.repo}`
        );
        return null;
      }

      const tags = await tagsResponse.json();

      // Find a tag that matches the given SHA
      const matchingTag = tags.find((tag) => tag.commit.sha === sha);

      return matchingTag ? matchingTag.name : null;
    } catch (error) {
      console.error("Error fetching tags:", error);
      return null;
    }
  }

  async fetchAllDeployments(repositories, environments) {
    const errors = [];
    const allDeploymentPromises = repositories.flatMap((repository) =>
      environments.map(async (env) => {
        try {
          return await this.fetchEnvironmentDeployment(repository, env);
        } catch (error) {
          errors.push(
            `Failed to fetch ${repository.repo}/${env}: ${error.message}`
          );
          return null;
        }
      })
    );

    const deployments = await Promise.all(allDeploymentPromises);

    // Filter out null results and format the data
    const validDeployments = deployments
      .filter((d) => d !== null)
      .map((deployment) => ({
        ...deployment,
        displayName: `${deployment.repository.owner}/${deployment.repository.repo}`,
      }));

    return {
      deployments: validDeployments,
      errors,
    };
  }
}
