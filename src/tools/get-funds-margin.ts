import { z } from "zod";
import { ToolHandler, ToolResponse, GetFundsMarginArgs, ToolEnv } from  "../types";
import { 
  UPSTOX_API_BASE_URL, 
  UPSTOX_API_FUNDS_MARGIN_ENDPOINT,
  HEADERS,
  ERROR_MESSAGES
} from "../constants";
import { Props, getAccessTokenFromSession, createSessionNotFoundError, createKVNotAvailableError, createAuthenticationExpiredError, createSessionUnavailableError } from "../utils";

export const getFundsMarginSchema = {
  segment: z.enum(["SEC", "COM"]).optional().describe("Segment filter: 'SEC' for equity & F&O, 'COM' for commodity. Omit to return aggregated funds for both segments.")
};

const GetFundsMarginArgsSchema = z.object(getFundsMarginSchema);

interface UpstoxFundsMarginResponse {
  status: string;
  data: {
    equity: {
      used_margin: number;
      payin_amount: number;
      span_margin: number;
      adhoc_margin: number;
      notional_cash: number;
      available_margin: number;
      exposure_margin: number;
    };
    commodity: {
      used_margin: number;
      payin_amount: number;
      span_margin: number;
      adhoc_margin: number;
      notional_cash: number;
      available_margin: number;
      exposure_margin: number;
    };
  };
}

export const getFundsMarginHandler: ToolHandler<GetFundsMarginArgs> = async (args: GetFundsMarginArgs, extra: { [key: string]: unknown }): Promise<ToolResponse> => {
  const validatedArgs = GetFundsMarginArgsSchema.parse(args);
  
  // Get session ID from props
  const props = extra.props as Props;
  if (!props?.sessionId) {
    return createSessionNotFoundError();
  }
  
  const env = extra.env as ToolEnv;
  // Get KV namespace from environment
  const kv = (env)?.OAUTH_KV;
  if (!kv) {
    return createKVNotAvailableError();
  }
  
  // Get access token from session
  const accessToken = await getAccessTokenFromSession(props.sessionId, kv);
  if (!accessToken) {
    return createSessionUnavailableError();
  }
  
  const url = new URL(`${UPSTOX_API_BASE_URL}${UPSTOX_API_FUNDS_MARGIN_ENDPOINT}`);
  
  if (validatedArgs.segment) {
    url.searchParams.append('segment', validatedArgs.segment);
  }
  
  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "Accept": HEADERS.ACCEPT,
      "Authorization": `Bearer ${accessToken}`
    }
  });

  if (response.status === 401) {
    return createAuthenticationExpiredError();
  }

  if (!response.ok) {
    throw new Error(ERROR_MESSAGES.API_ERROR);
  }

  const data = await response.json() as UpstoxFundsMarginResponse;
  
  return {
    content: [{
      type: "text",
      text: JSON.stringify(data, null, 2)
    }]
  };
};