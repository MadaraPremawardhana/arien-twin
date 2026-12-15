// ARIEN SNN-1 forecast client for the UE5 twin (Plane B) -> Plane A forecast service.
// Targets UE 5.5-5.7 (HTTP + Json modules). Not compiled or run yet: test in the ARIEN project.
//
// The twin does NOT run the forecast itself: it asks Plane A, which owns the weather cache and the
// model, so the dashboard, the API and the 3D view always show the same numbers. The twin then
// applies its own per-cell ray-cast shading to the unshaded result (see ApplyShading()).

#pragma once

#include "CoreMinimal.h"
#include "Components/ActorComponent.h"
#include "Interfaces/IHttpRequest.h"
#include "ArienSnnForecastComponent.generated.h"

USTRUCT(BlueprintType)
struct FArienHourlyForecast
{
	GENERATED_BODY()

	/** End of the hour, UTC */
	UPROPERTY(BlueprintReadOnly, Category = "ARIEN") FDateTime TimeUtc;
	/** Mean power over the hour for the whole array, unshaded (kW) */
	UPROPERTY(BlueprintReadOnly, Category = "ARIEN") float KwUnshaded = 0.f;
	/** Same per kWp (kW/kWp) */
	UPROPERTY(BlueprintReadOnly, Category = "ARIEN") float KwPerKwp = 0.f;
};

DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FArienForecastReady, const TArray<FArienHourlyForecast>&, Hours);
DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FArienForecastFailed, const FString&, Reason);

UCLASS(ClassGroup = (ARIEN), meta = (BlueprintSpawnableComponent))
class ARIENFORECAST_API UArienSnnForecastComponent : public UActorComponent
{
	GENERATED_BODY()

public:
	/** Plane A base URL, e.g. https://forecast.arien.example (no trailing slash) */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "ARIEN|Forecast") FString ServiceUrl = TEXT("http://127.0.0.1:8080");
	/** Optional bearer token for Plane A; keep it out of packaged builds that customers can unpack */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "ARIEN|Forecast") FString ApiToken;
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "ARIEN|Forecast") float TimeoutSeconds = 20.f;

	UPROPERTY(BlueprintAssignable, Category = "ARIEN|Forecast") FArienForecastReady OnForecastReady;
	UPROPERTY(BlueprintAssignable, Category = "ARIEN|Forecast") FArienForecastFailed OnForecastFailed;

	/**
	 * Ask Plane A for the SNN-1 forecast of one array.
	 * @param AzimuthDeg compass bearing the panels face (90 east, 180 south, 270 west)
	 * @param WeatherJson optional Open-Meteo-shaped hourly weather (UTC hour-end times). Leave empty to
	 *        let Plane A use its own cached weather for the site, which is the normal case.
	 */
	UFUNCTION(BlueprintCallable, Category = "ARIEN|Forecast")
	void RequestForecast(double Latitude, double Longitude, float TiltDeg, float AzimuthDeg, float Kwp, const FString& WeatherJson = TEXT(""));

	/** Multiply the unshaded forecast by the twin's per-hour unshaded fraction (1 - shading loss) from the
	 *  cell ray-casts. Arrays must be aligned hour by hour. */
	UFUNCTION(BlueprintPure, Category = "ARIEN|Forecast")
	static TArray<float> ApplyShading(const TArray<FArienHourlyForecast>& Hours, const TArray<float>& UnshadedFraction);

	/** Total kWh in a forecast (hourly kW x 1 h) */
	UFUNCTION(BlueprintPure, Category = "ARIEN|Forecast")
	static float TotalKwh(const TArray<FArienHourlyForecast>& Hours);

private:
	void HandleResponse(FHttpRequestPtr Request, FHttpResponsePtr Response, bool bOk);
};
