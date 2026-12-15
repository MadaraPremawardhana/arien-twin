// OPTIONAL: run arien_snn1.onnx inside Unreal with the Neural Network Engine (NNE), CPU runtime from
// the NNERuntimeORT plugin (enabled by default since UE 5.5). For offline demos only: the 24 input
// features per hour are computed by Plane A (/v1 feature builder), not re-implemented in C++, so the
// twin never holds a second copy of the sun-geometry and clear-sky code.
// Targets UE 5.5-5.7 NNE API (TSharedPtr models, ERunSyncStatus). Not compiled or run yet.

#pragma once

#include "CoreMinimal.h"
#include "UObject/Object.h"
#include "ArienSnnNNE.generated.h"

class UNNEModelData;
namespace UE::NNE { class IModelInstanceCPU; }

UCLASS(BlueprintType)
class ARIENFORECAST_API UArienSnnNNE : public UObject
{
	GENERATED_BODY()

public:
	/** The imported arien_snn1.onnx asset (drag the .onnx into the Content Browser with NNE enabled) */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "ARIEN|SNN") TObjectPtr<UNNEModelData> ModelData;

	static constexpr int32 HoursPerDay = 24;
	static constexpr int32 NumFeatures = 24;   // must equal len(config.FEATURES); checked in Init

	UFUNCTION(BlueprintCallable, Category = "ARIEN|SNN") bool Init();

	/** Features: Days x 24 x 24 floats, row-major, from Plane A. Returns Days x 24 values in kW/kWp
	 *  (clip to [0, 1.1] and zero at night as the service does). */
	UFUNCTION(BlueprintCallable, Category = "ARIEN|SNN") bool Run(const TArray<float>& Features, int32 Days, TArray<float>& OutYield);

private:
	TSharedPtr<UE::NNE::IModelInstanceCPU> Instance;
};
